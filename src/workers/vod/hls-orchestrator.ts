import { access, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { UnrecoverableError } from 'bullmq';
import HLS from 'hls-parser';
import { Disk, Hls, Jobs } from '../../constants.ts';
import { isVodLiveById } from '../../db/queries/vods.ts';
import { getVod, resolveKickSourceUrl, updateChapterDuringDownload } from '../../services/kick/index.ts';
import type { TenantContext } from '../../types/context.ts';
import { PLATFORMS, type Platform } from '../../types/platforms.ts';
import { createAutoLogger } from '../../utils/auto-tenant-logger.ts';
import { getRetryDelay, sleep, sleepWithSignal } from '../../utils/delay.ts';
import {
  getDirSizeBytes,
  getTmpDiskUsage,
  invalidateDiskUsageCache,
  isNoSpaceError,
  waitForDiskSpace,
} from '../../utils/disk-space.ts';
import { VodNotFoundError } from '../../utils/domain-errors.ts';
import { extractErrorDetails } from '../../utils/error.ts';
import { HttpError } from '../../utils/http-error.ts';
import { createSession, type ImpitSession } from '../../utils/impit-wrapper.ts';
import type { AppLogger } from '../../utils/logger.ts';
import { getTmpDirPath, getTmpFilePath } from '../../utils/path.ts';
import { createVodWorkerAlerts, safeUpdateAlert } from '../utils/alert-factories.ts';
import { convertHlsToMp4, detectFmp4FromPlaylist } from '../utils/ffmpeg.ts';
import { updateVodDurationDuringDownload } from './duration-updater.ts';
import {
  type DownloadSegment,
  downloadSegmentsParallel,
  type FetchPlaylistResult,
  fetchKickPlaylist,
  fetchTwitchPlaylist,
  localizeM3u8,
  localSegmentName,
  resolveDownloadStrategy,
} from './hls-utils.ts';

export interface HlsDownloadOptions {
  ctx: TenantContext;
  dbId: number;
  vodId: string;
  platform: Platform;
  platformUserId: string;
  platformUsername?: string | undefined;
  startedAt?: string | undefined;
  sourceUrl?: string | undefined;
  isLive?: boolean | undefined;
  discordMessageId?: string | null | undefined;
  streamerName?: string | undefined;
  onProgress?: ((segmentsDownloaded: number, totalSegments: number) => void) | undefined;
  /**
   * Admin cancel signal. For live jobs, reason 'stop' ends recording gracefully
   * (convert + continue the pipeline with what was captured); any other reason aborts.
   */
  signal?: AbortSignal | undefined;
  /**
   * Delete the downloaded segments + playlist right after the MP4 is built. Set when
   * the tenant doesn't keep HLS, so tmp holds one copy of the stream instead of two
   * while the VOD waits for upload/finalize.
   */
  pruneSegmentsAfterConvert?: boolean | undefined;
}

function isGracefulStop(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && signal.reason === Jobs.CANCEL_REASON_STOP;
}

function isHardAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && !isGracefulStop(signal);
}

function throwIfAborted(signal: AbortSignal | undefined, vodId: string): void {
  if (isHardAborted(signal)) {
    throw new UnrecoverableError(`Job cancelled by admin (vod ${vodId})`);
  }
}

export interface HlsDownloadResult {
  success: true;
  m3u8Path: string;
  outputDir: string;
  segmentCount: number;
  finalMp4Path: string;
}

interface HlsConvertOptions {
  vodId: string;
  onConversionProgress?: (percent: number) => void;
  discordMessageId?: string | null;
  onFfmpegStart?: (cmd: string) => void;
  signal?: AbortSignal | undefined;
  pruneSegments?: boolean;
}

interface HlsSegmentFilterResult {
  newSegments: HLS.types.Segment[];
  isStreamEnd: boolean;
  newLastSegmentUri: string;
  newNoChangeCount: number;
}

type SegmentWithMap = HLS.types.Segment & {
  map?: { uri?: string };
};

export async function downloadHlsStream(options: HlsDownloadOptions): Promise<HlsDownloadResult> {
  const { ctx, dbId, vodId, platform, startedAt, sourceUrl, isLive = false, onProgress } = options;
  const { tenantId } = ctx;
  const log = createAutoLogger(tenantId);

  const vodDir = getTmpDirPath({ tenantId, vodId });
  const finalMp4Path = getTmpFilePath({ tenantId, vodId });
  await mkdir(vodDir, { recursive: true });

  const m3u8Path = join(vodDir, `${vodId}.m3u8`);

  const impitSession = platform === PLATFORMS.KICK ? createSession(`kick-${options.platformUserId}`) : null;
  if (impitSession) log.info({ vodId }, 'Impit session created');

  try {
    if (isLive) {
      await runLivePollingLoop({
        ctx,
        vodId,
        platform,
        dbId,
        sourceUrl,
        startedAt,
        vodDir,
        m3u8Path,
        impitSession,
        log,
        concurrency: Hls.SEGMENT_CONCURRENCY,
        platformUserId: options.platformUserId,
        platformUsername: options.platformUsername,
        onProgress,
        signal: options.signal,
      });
    } else {
      await downloadArchivedVod({
        ctx,
        vodId,
        platform,
        sourceUrl,
        vodDir,
        m3u8Path,
        impitSession,
        log,
        onProgress,
      });
    }

    let hlsFfmpegCmd: string | undefined;
    const result = await convertAndCleanup(
      m3u8Path,
      finalMp4Path,
      vodDir,
      {
        vodId,
        onConversionProgress: (percent) => {
          if (options.discordMessageId != null) {
            const alertData = createVodWorkerAlerts().converting(vodId, percent);
            if (hlsFfmpegCmd != null) {
              alertData.fields = [
                ...(alertData.fields ?? []),
                { name: 'FFmpeg', value: `\`${hlsFfmpegCmd.substring(0, 500)}\``, inline: false },
              ];
            }
            safeUpdateAlert(options.discordMessageId, alertData, log, vodId);
          }
        },
        onFfmpegStart: (cmd) => {
          hlsFfmpegCmd = cmd;
        },
        discordMessageId: options.discordMessageId ?? null,
        signal: options.signal,
        pruneSegments: options.pruneSegmentsAfterConvert === true,
      },
      log
    );

    log.info({ vodId, platform, segmentCount: result.segmentCount }, 'HLS download and conversion complete');

    return {
      success: true,
      m3u8Path,
      outputDir: vodDir,
      segmentCount: result.segmentCount,
      finalMp4Path: result.finalMp4Path,
    };
  } finally {
    if (impitSession) {
      impitSession.close();
      log.info({ vodId }, 'Impit session closed');
    }
  }
}

/**
 * Candidate file names for a DMCA-muted segment line (`N-muted.ts`), in
 * priority order: the plain name (`N.ts`, how index-muted-* playlists name
 * the original), the `-unmuted` name (`N-unmuted.ts`, how index-dvr
 * playlists name it), and finally the muted file itself.
 */
function mutedSegmentCandidates(mutedUri: string): string[] {
  return [mutedUri.replace('-muted', ''), mutedUri.replace('-muted', '-unmuted'), mutedUri];
}

async function convertAndCleanup(
  m3u8Path: string,
  finalMp4Path: string,
  vodDir: string,
  options: HlsConvertOptions,
  log: AppLogger
): Promise<{ segmentCount: number; finalMp4Path: string }> {
  const { vodId } = options;

  let m3u8Content = await readFile(m3u8Path, 'utf8');

  let playlistModified = false;
  const lines = m3u8Content.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line != null && line !== '' && !line.startsWith('#') && line.includes('-muted')) {
      // Prefer whichever original (non-muted) file actually exists on disk,
      // matching the candidate order used at download time. If none exists,
      // leave the -muted line intact (the muted file is what got downloaded).
      for (const candidate of mutedSegmentCandidates(line)) {
        try {
          await access(join(vodDir, candidate));
          if (candidate !== line) {
            lines[i] = candidate;
            playlistModified = true;
          }
          break;
        } catch {
          // candidate file doesn't exist; try the next name
        }
      }
    }
  }

  if (playlistModified) {
    m3u8Content = lines.join('\n');
    await writeFile(m3u8Path, m3u8Content, 'utf8');
    log.info({ vodId }, 'Updated m3u8 playlist to use available non-muted segments');
  }

  const isFmp4 = detectFmp4FromPlaylist(m3u8Content);

  // A stream-copy remux writes roughly as many bytes as the segments occupy, so
  // make sure that much is free first. If the disk is full we wait (the guard is
  // pausing other work and uploads/finalize are freeing space) rather than fail
  // and lose hours of recording.
  const segmentBytes = await getDirSizeBytes(vodDir);
  const diskWait = {
    requiredBytes: Math.ceil(segmentBytes * Disk.CONVERSION_HEADROOM_FACTOR),
    log,
    signal: options.signal,
    logContext: { vodId, phase: 'convert', segmentBytes },
  };
  await waitForDiskSpace(diskWait);

  log.info({ vodId, isFmp4 }, 'Converting HLS to MP4');
  for (;;) {
    try {
      await convertHlsToMp4(m3u8Path, finalMp4Path, {
        vodId,
        isFmp4,
        signal: options.signal,
        ...(options.onConversionProgress && { onProgress: options.onConversionProgress }),
        ...(options.onFfmpegStart && { onStart: options.onFfmpegStart }),
      });
      break;
    } catch (error) {
      // Space can still run out mid-conversion (other jobs writing at the same time).
      // The partial .part output is already deleted; wait for space and redo it.
      if (isNoSpaceError(error) && !isHardAborted(options.signal)) {
        log.warn({ vodId }, 'Disk filled up during HLS -> MP4 conversion - waiting and retrying');
        invalidateDiskUsageCache();
        await waitForDiskSpace(diskWait);
        continue;
      }
      throw error;
    }
  }

  const files = await readdir(vodDir);
  const segmentCount = files.filter((f) => f.endsWith('.mp4') || f.endsWith('.ts')).length;

  if (options.pruneSegments === true) {
    await pruneHlsArtifacts(vodDir, finalMp4Path, log, vodId);
  }

  return { segmentCount, finalMp4Path };
}

/**
 * Removes everything in the work dir except the final MP4 (segments, init
 * segments, playlist). Only safe when the tenant does not keep HLS output.
 */
async function pruneHlsArtifacts(vodDir: string, finalMp4Path: string, log: AppLogger, vodId: string): Promise<void> {
  const keep = new Set([finalMp4Path]);
  let removed = 0;
  for (const name of await readdir(vodDir)) {
    const fullPath = join(vodDir, name);
    if (keep.has(fullPath)) continue;
    try {
      await rm(fullPath, { recursive: true, force: true });
      removed++;
    } catch (err) {
      log.warn({ vodId, file: name, error: extractErrorDetails(err).message }, 'Failed to prune HLS artifact');
    }
  }
  invalidateDiskUsageCache();
  log.info({ vodId, removed }, 'Pruned HLS segments from tmp after MP4 conversion (saveHLS disabled)');
}

export function filterNewSegments(
  segments: HLS.types.Segment[],
  downloadedSegments: Set<string>,
  lastSegmentUri: string | null,
  noChangeCount: number
): HlsSegmentFilterResult {
  const lastSegment = segments.at(-1);
  const currentLastUri = lastSegment != null ? localSegmentName(lastSegment.uri) : '';

  if (currentLastUri !== '' && currentLastUri === lastSegmentUri) {
    noChangeCount++;
  } else {
    lastSegmentUri = currentLastUri;
    noChangeCount = 0;
  }

  const isStreamEnd = noChangeCount >= Hls.NO_CHANGE_THRESHOLD;

  const newSegments = segments.filter((seg) => !downloadedSegments.has(localSegmentName(seg.uri)));

  return { newSegments, isStreamEnd, newLastSegmentUri: currentLastUri, newNoChangeCount: noChangeCount };
}

/**
 * Whether an error indicates the VOD no longer exists on the platform
 * (e.g. deleted by the streamer mid-stream). These are terminal — polling
 * the same VOD will never succeed.
 */
export function isVodGoneError(error: unknown): boolean {
  if (error instanceof VodNotFoundError) return true;
  if (error instanceof HttpError) return error.statusCode === 404 || error.statusCode === 410;
  if (error instanceof Error) {
    const message = error.message.toLowerCase();
    const statusMatch = message.match(/status (\d+)/);
    if (statusMatch?.[1] != null) {
      const status = parseInt(statusMatch[1], 10);
      if (status === 404 || status === 410) return true;
    }
    // Twitch GQL returns "The requested content does not exist..." for deleted VODs
    return message.includes('does not exist') || message.includes('not found');
  }
  return false;
}

interface LivePollingContext {
  ctx: TenantContext;
  vodId: string;
  platform: Platform;
  dbId: number;
  sourceUrl?: string | undefined;
  startedAt?: string | undefined;
  vodDir: string;
  m3u8Path: string;
  impitSession: ImpitSession | null;
  log: AppLogger;
  concurrency: number;
  /** Platform account identity, used to re-resolve a missing Kick source URL. */
  platformUserId?: string | undefined;
  platformUsername?: string | undefined;
  onProgress?: ((segmentsDownloaded: number, totalSegments: number) => void) | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Best-effort re-resolution of a Kick source URL for the live poll loop, used
 * when the URL captured at enqueue time is missing (e.g. the playback API was
 * not ready when the stream first went live). Resolves once and mutates
 * ctx.sourceUrl so subsequent polls reuse it. Transient failures leave it unset
 * so the next poll retries; a deleted VOD throws VodNotFoundError.
 */
async function ensureKickSourceUrl(ctx: LivePollingContext): Promise<void> {
  if (ctx.sourceUrl != null && ctx.sourceUrl !== '') {
    return;
  }
  const { platformUsername, platformUserId, log, vodId } = ctx;
  if (platformUsername == null) {
    return;
  }

  try {
    const vod = await getVod(platformUsername, vodId, `kick-${platformUserId ?? ''}`);
    const sourceUrl = await resolveKickSourceUrl(vod);
    if (sourceUrl != null) {
      ctx.sourceUrl = sourceUrl;
      log.info({ vodId }, 'Re-resolved Kick source URL for live poll loop');
    }
  } catch (error) {
    if (error instanceof VodNotFoundError) {
      throw error;
    }
    // Transient failure — leave sourceUrl unset; the next poll will retry.
    log.debug({ vodId, err: extractErrorDetails(error).message }, 'Kick source URL not resolvable yet');
  }
}

async function runLivePollingLoop(ctx: LivePollingContext): Promise<void> {
  const { vodId, platform, log, concurrency, onProgress } = ctx;

  let consecutiveErrors = 0;
  let noChangePollCount = 0;
  let lastSegmentUri: string | null = null;

  const downloadedSegments = new Set<string>(
    await readdir(ctx.vodDir).then((files) => files.filter((f) => f.endsWith('.ts') || f.endsWith('.mp4')))
  );

  // Media position (sum of downloaded segment durations), used for chapter boundaries.
  // Deliberately NOT wall-clock time, which drifts with clock skew.
  let mediaTimeSeconds = 0;
  let pendingChapterUpdate: Promise<void> | null = null;

  // After pausing for disk space, do one full catch-up fetch even if the stream
  // has ended meanwhile: the platform's VOD playlist still lists every segment,
  // so nothing recorded while we were paused is lost.
  let catchUpPending = false;

  const waitForSpace = async (reason: string) => {
    await waitForDiskSpace({
      // Resume with some margin above the critical threshold so we don't flap.
      requiredBytes: Disk.RESUME_MARGIN_GB * 1024 ** 3,
      log,
      signal: ctx.signal,
      logContext: { vodId, phase: 'live-download', reason },
    });
    catchUpPending = true;
    noChangePollCount = 0;
    // A failed batch can leave entries (e.g. fMP4 init segments, which are marked
    // before download) in the set without the file on disk. Trust the disk.
    downloadedSegments.clear();
    for (const f of await readdir(ctx.vodDir)) {
      if (f.endsWith('.ts') || f.endsWith('.mp4')) downloadedSegments.add(f);
    }
  };

  let streamEnded = false;
  while (!streamEnded) {
    if (isGracefulStop(ctx.signal)) {
      log.info({ vodId }, 'Live recording stopped by admin - finalizing what was captured');
      break;
    }
    throwIfAborted(ctx.signal, vodId);

    try {
      // Critically low on tmp space: stop writing until space comes back instead of
      // letting segment writes and ffmpeg fail with ENOSPC.
      const usage = await getTmpDiskUsage();
      if (usage.pressure === 'critical') {
        await waitForSpace('critical-threshold');
        continue;
      }

      // Stop polling as soon as the VOD is no longer marked live (stream ended,
      // or a deleted VOD was marked offline by the monitor/another worker).
      const stillLive = catchUpPending ? true : await isVodLiveById(ctx.ctx.db, ctx.dbId);
      if (catchUpPending) {
        log.info({ vodId }, 'Catch-up poll after disk wait');
        catchUpPending = false;
      }
      if (!stillLive) {
        log.info({ vodId }, 'VOD no longer marked live - stopping live polling');
        streamEnded = true;
        break;
      }

      // Kick: if the enqueue-time source URL is missing, resolve it now so the
      // loop is self-sufficient (retries naturally on the next poll until it
      // succeeds or the VOD is gone).
      if (platform === PLATFORMS.KICK) {
        await ensureKickSourceUrl(ctx);
      }

      const playlist = await fetchPlaylist(ctx, {
        attempts: 3,
        baseDelayMs: 2000,
        shouldRetry: (err) => {
          if (err instanceof HttpError) return err.statusCode === 403 || err.statusCode >= 500;
          const match = (err as Error).message?.match(/status (\d+)/);
          if (match && match[1] != null) {
            const status = parseInt(match[1], 10);
            return status === 403 || status >= 500;
          }
          return false;
        },
      });

      const { variantM3u8String, baseURL } = playlist;
      const parsed = HLS.parse(variantM3u8String) as HLS.types.MediaPlaylist;
      const segments = parsed.segments ?? [];

      // Seed media position for resumed downloads (segments already on disk).
      // downloadSegment keys and on-disk filenames use path-safe local names,
      // so the duration map is keyed the same way.
      if (mediaTimeSeconds === 0) {
        const durationMap = new Map<string, number>(
          segments.map((seg) => [localSegmentName(seg.uri), seg.duration ?? 0])
        );
        for (const uri of downloadedSegments) {
          const d = durationMap.get(uri);
          if (d != null) mediaTimeSeconds += d;
        }
      }

      // Write the localized playlist to disk so downstream consumers (ffmpeg,
      // ffprobe, copy worker) read segments from the VOD directory instead of
      // re-fetching absolute URIs over the network.
      await writeFile(ctx.m3u8Path, localizeM3u8(variantM3u8String));

      const result = filterNewSegments(segments, downloadedSegments, lastSegmentUri, noChangePollCount);

      if (result.isStreamEnd) {
        log.info({ vodId }, 'Stream end detected');
        streamEnded = true;
        break;
      }

      if (noChangePollCount > 0 && result.newNoChangeCount === 0) {
        log.info({ vodId, resumedAfter: noChangePollCount }, 'New segments resumed');
      }

      lastSegmentUri = result.newLastSegmentUri;
      noChangePollCount = result.newNoChangeCount;

      if (result.newSegments.length > 0) {
        const strategy = resolveDownloadStrategy(platform, ctx.impitSession);

        const totalDuration = segments.reduce((sum, seg) => sum + (seg.duration ?? 0), 0);

        const segmentsToDownload: { uri: string }[] = [];
        const newSegmentsTyped = result.newSegments as SegmentWithMap[];
        for (const seg of newSegmentsTyped) {
          const mapUri = seg.map?.uri;
          if (mapUri != null) {
            const localMapName = localSegmentName(mapUri);
            if (!downloadedSegments.has(localMapName)) {
              downloadedSegments.add(localMapName);
              segmentsToDownload.push({ uri: mapUri });
            }
          }
          segmentsToDownload.push(seg);
        }

        await downloadSegmentsParallel(
          segmentsToDownload,
          ctx.vodDir,
          baseURL,
          strategy,
          concurrency,
          Hls.SEGMENT_RETRY_ATTEMPTS,
          log,
          (_completedCount) => onProgress?.(downloadedSegments.size, totalDuration),
          (batchCompleted) => onProgress?.(downloadedSegments.size + batchCompleted, totalDuration)
        );

        for (const seg of result.newSegments) {
          downloadedSegments.add(localSegmentName(seg.uri));
          mediaTimeSeconds += seg.duration ?? 0;
        }
      }

      consecutiveErrors = 0;

      if (platform === PLATFORMS.KICK) {
        pendingChapterUpdate = updateChapterDuringDownload(
          ctx.ctx,
          ctx.dbId,
          vodId,
          Math.floor(mediaTimeSeconds)
        ).catch((err) => {
          log.warn(extractErrorDetails(err), 'chapter update failed');
        });
      }
      updateVodDurationDuringDownload(ctx.ctx, ctx.dbId, vodId, platform, ctx.m3u8Path, variantM3u8String).catch(
        (err) => {
          log.warn(extractErrorDetails(err), 'duration update failed');
        }
      );

      await sleepWithSignal(Hls.POLL_INTERVAL_MS, ctx.signal);
    } catch (error) {
      if (error instanceof UnrecoverableError) throw error;

      if (isNoSpaceError(error)) {
        // Disk filled between our check and the write. Not a platform error: don't
        // count it toward MAX_CONSECUTIVE_ERRORS, just wait and catch up.
        log.warn({ vodId }, 'Segment write hit ENOSPC - pausing live download until space frees up');
        await waitForSpace('enospc');
        continue;
      }

      if (isVodGoneError(error)) {
        // The VOD no longer exists on the platform — retrying this attempt or
        // re-polling will never succeed. Fail fast so the worker can mark the
        // VOD offline and stop.
        const details = extractErrorDetails(error);
        log.error({ ...details, vodId }, 'VOD no longer exists on platform - failing live poll fast');
        throw new VodNotFoundError(vodId, 'live HLS polling');
      }

      const details = extractErrorDetails(error);

      log.error({ ...details, vodId }, 'Poll cycle error');
      consecutiveErrors++;
      await sleep(getRetryDelay(consecutiveErrors));

      if (consecutiveErrors > Hls.MAX_CONSECUTIVE_ERRORS) {
        throw new Error(`Live HLS polling failed after ${consecutiveErrors} consecutive errors`);
      }
    }
  }

  // Await the last in-flight chapter update so it can't race with finalization
  if (pendingChapterUpdate != null) {
    await pendingChapterUpdate;
  }
}

interface ArchivedVodContext {
  ctx: TenantContext;
  vodId: string;
  platform: Platform;
  sourceUrl?: string | undefined;
  vodDir: string;
  m3u8Path: string;
  impitSession: ImpitSession | null;
  log: AppLogger;
  onProgress?: ((segmentsDownloaded: number, totalSegments: number) => void) | undefined;
}

async function downloadArchivedVod(ctx: ArchivedVodContext): Promise<void> {
  const { vodId, platform, vodDir, m3u8Path, impitSession, log, onProgress } = ctx;

  const playlist = await fetchPlaylist(ctx, { attempts: 3, baseDelayMs: 2000 });

  const { variantM3u8String, baseURL } = playlist;

  await writeFile(m3u8Path, localizeM3u8(variantM3u8String));

  const parsed = HLS.parse(variantM3u8String) as HLS.types.MediaPlaylist;
  const rawSegments = (parsed.segments ?? []) as SegmentWithMap[];

  if (rawSegments.length === 0) {
    throw new Error('No segments found in HLS playlist');
  }

  const segmentsToDownload: DownloadSegment[] = [];
  const seenUris = new Set<string>();

  for (const seg of rawSegments) {
    const mapUri = seg.map?.uri;
    if (mapUri != null && !seenUris.has(mapUri)) {
      seenUris.add(mapUri);
      segmentsToDownload.push({ uri: mapUri });
    }
    if (!seenUris.has(seg.uri)) {
      seenUris.add(seg.uri);

      // Twitch DMCA-mutes specific VOD segments, referenced with a `-muted`
      // suffix. The original (audio-bearing) segment often stays fetchable
      // for a while after the stream ends, so prefer it under every known
      // name over the muted file, and only use that if they all 403/404.
      if (platform === PLATFORMS.TWITCH && seg.uri.includes('-muted')) {
        const candidates = mutedSegmentCandidates(seg.uri);
        const primary = candidates[0];
        if (primary != null) {
          for (const candidate of candidates) seenUris.add(candidate);
          segmentsToDownload.push({ uri: primary, fallbackUris: candidates.slice(1) });
        }
      } else {
        segmentsToDownload.push({ uri: seg.uri });
      }
    }
  }

  log.debug({ vodId, count: segmentsToDownload.length }, 'Found segments to download (including init)');

  const strategy = resolveDownloadStrategy(platform, impitSession);

  await downloadSegmentsParallel(
    segmentsToDownload,
    vodDir,
    baseURL,
    strategy,
    Hls.SEGMENT_CONCURRENCY,
    Hls.SEGMENT_RETRY_ATTEMPTS,
    log,
    (completedCount) => onProgress?.(completedCount, segmentsToDownload.length),
    (completedCount, total) => onProgress?.(completedCount, total)
  );
}

export async function fetchPlaylist(
  ctx: LivePollingContext | ArchivedVodContext,
  retryOptions?: {
    attempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    shouldRetry?: (error: unknown) => boolean;
  }
): Promise<FetchPlaylistResult> {
  const tenantId = ctx.ctx.tenantId;

  if (ctx.platform === PLATFORMS.TWITCH) {
    return fetchTwitchPlaylist(ctx.vodId, ctx.log, tenantId, retryOptions);
  }
  return fetchKickPlaylist(ctx.vodId, ctx.sourceUrl, ctx.log, ctx.impitSession ?? undefined, retryOptions);
}
