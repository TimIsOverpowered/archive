import fs from 'node:fs';
import pathMod from 'node:path';
import { pipeline } from 'node:stream/promises';
import HLS from 'hls-parser';
import pLimit from 'p-limit';
import { getM3u8 as getTwitchM3u8, getVodTokenSig } from '../../services/twitch/index.ts';
import { PLATFORMS } from '../../types/platforms.ts';
import { jitter, sleep } from '../../utils/delay.ts';
import { extractErrorDetails } from '../../utils/error.ts';
import { request, segmentDownloadAgent } from '../../utils/http-client.ts';
import { HttpError } from '../../utils/http-error.ts';
import { createSession, type ImpitSession } from '../../utils/impit-wrapper.ts';
import type { AppLogger } from '../../utils/logger.ts';
import { fileExists } from '../../utils/path.ts';
import type { RetryOptions } from '../../utils/retry.ts';

export type DownloadStrategy =
  | { type: 'fetch'; signal?: AbortSignal; abort: () => void }
  | { type: 'impit'; session: ImpitSession; signal?: AbortSignal; abort: () => void };

export interface DownloadSegment {
  uri: string;
  /**
   * Alternative URIs tried in order when the primary fails with 403/404,
   * e.g. the `-muted` counterpart of a non-muted Twitch segment.
   */
  fallbackUris?: string[];
}

/**
 * Whether an error indicates the segment is gone from the CDN (403/404),
 * i.e. that a fallback candidate should be tried instead of failing.
 */
export function isSegmentUnavailableError(error: unknown): boolean {
  if (error instanceof HttpError) return error.statusCode === 403 || error.statusCode === 404;
  if (error instanceof Error) {
    const match = error.message.match(/status (\d+)/);
    if (match?.[1] != null) {
      const status = parseInt(match[1], 10);
      return status === 403 || status === 404;
    }
  }
  return false;
}

const ABSOLUTE_URI = /^https?:\/\//i;

/**
 * Resolve a (possibly absolute) segment URI against the variant playlist base.
 * Absolute URIs (used by some Kick/CloudFront playlists) are returned unchanged;
 * relative URIs are joined onto `baseURL`.
 */
export function resolveSegmentUrl(baseURL: string, uri: string): string {
  if (ABSOLUTE_URI.test(uri)) {
    return uri;
  }
  const base = baseURL.endsWith('/') ? baseURL : `${baseURL}/`;
  return `${base}${uri}`;
}

/**
 * A path-safe local filename for a (possibly absolute) segment URI. Absolute
 * URIs reduce to their basename so they can be stored as flat files inside the
 * VOD directory; relative URIs are used as-is.
 */
export function localSegmentName(uri: string): string {
  if (ABSOLUTE_URI.test(uri)) {
    try {
      const pathname = new URL(uri).pathname;
      const name = pathname.substring(pathname.lastIndexOf('/') + 1);
      return name || 'segment';
    } catch {
      return 'segment';
    }
  }
  return uri;
}

const EXT_X_MAP_URI = /^(#EXT-X-MAP:.*URI=")([^"]+)(")/i;

/**
 * Rewrite a media playlist so every segment/init URI references the flat
 * on-disk file names instead of absolute URLs (e.g. Kick/CloudFront VODs),
 * letting ffmpeg/ffprobe read segments from the VOD directory without
 * re-fetching over the network. Relative URIs are left untouched, and
 * `-muted` suffixes survive so the mute-reconciliation logic still matches.
 */
export function localizeM3u8(content: string): string {
  return content
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed === '') return line;
      if (trimmed.startsWith('#')) {
        const mapMatch = EXT_X_MAP_URI.exec(trimmed);
        if (mapMatch != null && mapMatch[2] != null) {
          return `${mapMatch[1]}${localSegmentName(mapMatch[2])}${mapMatch[3]}`;
        }
        return line;
      }
      return localSegmentName(trimmed);
    })
    .join('\n');
}

/**
 * Try candidate segment URIs in order. The first fetch that succeeds (or
 * fails with anything other than 403/404) decides the outcome: success
 * returns the winning URI, any other failure propagates. When every
 * candidate fails with 403/404, the last error is thrown.
 */
export async function trySegmentCandidates(
  candidates: string[],
  fetchSegment: (uri: string) => Promise<void>,
  onUnavailable?: (uri: string, error: unknown) => void
): Promise<string> {
  let lastError: unknown = null;

  for (let i = 0; i < candidates.length; i++) {
    const uri = candidates[i];
    if (uri == null) break;

    try {
      await fetchSegment(uri);
      return uri;
    } catch (error: unknown) {
      const hasNext = i + 1 < candidates.length;
      if (hasNext && isSegmentUnavailableError(error)) {
        lastError = error;
        onUnavailable?.(uri, error);
        continue;
      }
      throw error;
    }
  }

  if (lastError != null) throw lastError;
  throw new Error('No segment candidates provided');
}

export function resolveDownloadStrategy(
  platform: typeof PLATFORMS.KICK | typeof PLATFORMS.TWITCH,
  impitSession: ImpitSession | null
): DownloadStrategy {
  const controller = new AbortController();

  if (platform === PLATFORMS.KICK && impitSession) {
    return {
      type: 'impit',
      session: impitSession,
      signal: controller.signal,
      abort: () => {
        controller.abort();
      },
    };
  }

  return {
    type: 'fetch',
    signal: controller.signal,
    abort: () => {
      controller.abort();
    },
  };
}

export interface FetchPlaylistResult {
  variantM3u8String: string;
  baseURL: string;
}

/**
 * Download segments in parallel using p-limit for concurrency control
 * Universal function - works with both .ts and .mp4 (fMP4) segments
 * Supports both fetch (Twitch) and Impit (Kick) download strategies
 * Uses Promise.allSettled with abort-on-first-failure to stop in-flight downloads
 * Segments may carry fallbackUris, tried in order when the primary 403s/404s
 * (e.g. a `-muted` counterpart); the file is stored under the URI that won.
 */
export async function downloadSegmentsParallel(
  segments: DownloadSegment[],
  vodDir: string,
  baseURL: string,
  strategy: DownloadStrategy,
  concurrency: number,
  retryAttempts: number,
  log: AppLogger,
  onBatchComplete?: (completedCount: number, totalSegments: number) => void,
  onProgress?: (completedCount: number, totalSegments: number) => void
): Promise<void> {
  const limit = pLimit(concurrency);
  let completedCount = 0;
  const totalSegments = segments.length;
  let lastBucket = -1;
  let fallbackCount = 0;

  log.debug(
    { count: totalSegments, concurrency, retryAttempts, strategy: strategy.type },
    `Starting parallel segment download`
  );

  const abortRef = {
    aborted: false,
    trigger: () => {
      abortRef.aborted = true;
      strategy.abort();
    },
  };

  const isAborted = () => abortRef.aborted || strategy.signal?.aborted;

  const results = await Promise.allSettled(
    segments.map(async (segment) => {
      if (isAborted() === true) {
        return;
      }

      const candidates = [segment.uri, ...(segment.fallbackUris ?? [])];
      const tempPath = `${pathMod.join(vodDir, localSegmentName(segment.uri))}.tmp`;

      const candidateExists = (
        await Promise.all(candidates.map((uri) => fileExists(pathMod.join(vodDir, localSegmentName(uri)))))
      ).some((found) => found);

      if (candidateExists) {
        completedCount++;
        if (onProgress && totalSegments > 0) {
          const bucket = Math.floor(((completedCount / totalSegments) * 100) / 25) * 25;
          if (bucket > lastBucket) {
            lastBucket = bucket;
            onProgress(completedCount, totalSegments);
          }
        }
        return;
      }

      let succeededUri = segment.uri;

      try {
        await limit(async () => {
          if (isAborted() === true) {
            throw new Error('Aborted');
          }

          await sleep(jitter(5));

          const fetchSegment = async (uri: string): Promise<void> => {
            const segmentUrl = resolveSegmentUrl(baseURL, uri);
            if (strategy.type === 'fetch') {
              const response = await request(segmentUrl, {
                responseType: 'response',
                signal: strategy.signal,
                timeoutMs: 30000,
                dispatcher: segmentDownloadAgent,
                retryOptions: {
                  attempts: retryAttempts,
                },
                // A 403/404 on a segment is expected (deleted/purged segment)
                // and either handled by a fallback candidate or surfaced by
                // the caller — keep it out of the error log.
                suppressErrorLog: (error) => isSegmentUnavailableError(error),
              });

              const writer = fs.createWriteStream(tempPath);
              await pipeline(response.body, writer);
            } else {
              await strategy.session.streamToFile(segmentUrl, tempPath, {
                timeoutMs: 30000,
                attempts: retryAttempts,
                ...(strategy.signal != null && { signal: strategy.signal }),
              });
            }
          };

          succeededUri = await trySegmentCandidates(candidates, fetchSegment, (uri, error) => {
            fallbackCount++;
            log.debug(
              { uri, error: extractErrorDetails(error).message },
              'Segment candidate unavailable (403/404), trying fallback'
            );
            void fs.promises.unlink(tempPath).catch(() => {});
          });
        });

        await fs.promises.rename(tempPath, pathMod.join(vodDir, localSegmentName(succeededUri)));
        completedCount++;

        if (onProgress && totalSegments > 0) {
          const bucket = Math.floor(((completedCount / totalSegments) * 100) / 25) * 25;
          if (bucket > lastBucket) {
            lastBucket = bucket;
            onProgress(completedCount, totalSegments);
          }
        }

        log.debug({ uri: segment.uri, current: completedCount, total: totalSegments }, `Segment downloaded`);
      } catch (error: unknown) {
        if (isAborted() === true) {
          return;
        }

        const lastError = error instanceof Error ? error : new Error(String(error));

        try {
          await fs.promises.unlink(tempPath).catch(() => {});
        } catch {}

        log.debug({ uri: segment.uri, error: lastError.message }, `Failed to download segment`);
        abortRef.trigger();
        throw lastError;
      }
    })
  );

  const firstRejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (firstRejected) {
    const err = firstRejected.reason instanceof Error ? firstRejected.reason : new Error(String(firstRejected.reason));
    throw err;
  }

  if (abortRef.aborted !== true) {
    if (fallbackCount > 0) {
      log.info({ total: totalSegments, fallbackCount }, 'Segments downloaded via fallback candidates');
    }
    log.debug({ total: totalSegments }, `All segments downloaded successfully`);
    if (onBatchComplete) {
      onBatchComplete(completedCount, totalSegments);
    }
  }
}

export async function cleanupOrphanedTmpFiles(vodDir: string, log: AppLogger): Promise<void> {
  try {
    const files = await fs.promises.readdir(vodDir);

    for (const file of files) {
      if (file.endsWith('.tmp')) {
        const filePath = pathMod.join(vodDir, file);

        try {
          await fs.promises.unlink(filePath);
          log.debug({ file }, 'Cleaned up orphaned .tmp file');
        } catch (error) {
          log.warn({ error: extractErrorDetails(error).message, file }, 'Failed to clean up orphaned .tmp file');
        }
      }
    }
  } catch (error) {
    log.warn({ error: extractErrorDetails(error).message }, 'Failed to scan for orphaned files in directory');
  }
}

export async function fetchTwitchPlaylist(
  vodId: string,
  log: AppLogger,
  tenantId?: string,
  retryOptions?: {
    attempts?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    shouldRetry?: (error: unknown) => boolean;
  }
): Promise<FetchPlaylistResult> {
  const opts =
    retryOptions != null &&
    [retryOptions.attempts, retryOptions.baseDelayMs, retryOptions.maxDelayMs].some((v) => v !== undefined);
  const tokenSig = await getVodTokenSig(
    vodId,
    tenantId,
    opts
      ? Object.fromEntries(
          Object.entries({
            attempts: retryOptions.attempts,
            baseDelayMs: retryOptions.baseDelayMs,
            maxDelayMs: retryOptions.maxDelayMs,
          }).filter(([, v]) => v !== undefined)
        )
      : undefined
  );

  const masterPlaylistContent = await getTwitchM3u8(String(vodId), tokenSig.value, tokenSig.signature, retryOptions);

  if (masterPlaylistContent == null || masterPlaylistContent === '') {
    log.error({ vodId }, 'Failed to fetch Twitch master playlist');
    throw new Error('Empty Twitch master playlist');
  }

  const parsedMaster: HLS.types.MasterPlaylist | HLS.types.MediaPlaylist = HLS.parse(masterPlaylistContent);

  if (parsedMaster == null) {
    log.error({ vodId }, 'Failed to parse Twitch master playlist');
    throw new Error('Failed to parse Twitch master playlist');
  }

  const variants = (parsedMaster as HLS.types.MasterPlaylist).variants ?? [];

  if (variants.length === 0) {
    log.error({ vodId }, 'No variant URL found in master playlist');
    throw new Error('No variant URL found in master playlist');
  }

  const candidates = buildTwitchVariantCandidates(variants);

  return fetchFirstAvailableVariant(
    candidates,
    (url) => request(url, { responseType: 'text', retryOptions }),
    log,
    vodId
  );
}

/**
 * Build an ordered list of candidate variant playlist URLs, highest quality
 * first. We only ever consider two: the chunked (1440p source) variant — used
 * directly if listed, otherwise derived from the first variant — and the 1080p
 * transcode. If both 403, the download fails as usual.
 */
export function buildTwitchVariantCandidates(variants: HLS.types.Variant[]): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();

  const push = (url: string | undefined) => {
    if (url != null && url !== '' && !seen.has(url)) {
      seen.add(url);
      candidates.push(url);
    }
  };

  const firstVariant = variants[0];

  // Primary: the chunked (1440p source) variant.
  const chunkedVariant = variants.find((v) => v.uri.includes('/chunked/'));
  if (chunkedVariant != null) {
    push(chunkedVariant.uri);
  } else if (firstVariant != null) {
    const domain = (() => {
      try {
        return new URL(firstVariant.uri).origin;
      } catch {
        return null;
      }
    })();
    const hashMatch = firstVariant.uri.match(/(?:https?:\/\/[^/]+)\/([^/]+)\/[^/]+\/index-/);
    const hash = hashMatch?.[1] ?? null;
    const suffix = firstVariant.uri.split('/').pop();
    push(domain != null && hash != null && suffix != null ? `${domain}/${hash}/chunked/${suffix}` : firstVariant.uri);
  }

  // Fallback: the 1080p transcode variant only.
  const hdVariant = variants.find((v) => !v.uri.includes('/chunked/') && v.resolution?.height === 1080);
  push(hdVariant?.uri);

  return candidates;
}

/**
 * Fetch the first candidate variant playlist that is available. A 403 (the
 * variant has been deleted, e.g. Twitch removes the 1440p source after ~a week)
 * falls through to the next (lower) candidate. Any other error is thrown as-is.
 */
export async function fetchFirstAvailableVariant(
  candidates: string[],
  fetchVariant: (url: string) => Promise<string>,
  log: AppLogger,
  vodId: string
): Promise<FetchPlaylistResult> {
  let lastUnavailable: unknown = null;

  for (const url of candidates) {
    try {
      const variantM3u8String = await fetchVariant(url);
      const baseURL = url.substring(0, url.lastIndexOf('/'));
      return { variantM3u8String, baseURL };
    } catch (error: unknown) {
      if (error instanceof HttpError && error.statusCode === 403) {
        log.warn(
          { error: extractErrorDetails(error).message, vodId, url },
          'Twitch variant unavailable (403), falling back to next variant'
        );
        lastUnavailable = error;
        continue;
      }
      throw error;
    }
  }

  if (lastUnavailable != null) {
    throw lastUnavailable;
  }
  throw new Error(`No available Twitch variant for vodId=${vodId}`);
}

export async function fetchKickPlaylist(
  vodId: string,
  sourceUrl: string | undefined,
  log: AppLogger,
  session?: ImpitSession,
  retryOptions?: { attempts?: number; maxDelayMs?: number; shouldRetry?: RetryOptions['shouldRetry'] }
): Promise<FetchPlaylistResult> {
  const fetchUrl = sourceUrl;

  if (fetchUrl == null || fetchUrl === '') {
    log.error({ vodId }, 'No Kick HLS source URL provided. Cannot continue download.');
    throw new Error('No Kick HLS source URL provided');
  }

  let baseURL: string = '';

  // Fallback: unreachable in production (live loop always passes impitSession),
  // but keyed by vodId to avoid unbounded map growth if ever called directly.
  const tempSession = session ?? createSession(`kick-fallback-${vodId}`);

  try {
    if (fetchUrl.includes('master.m3u8')) {
      const baseEndpoint = fetchUrl.substring(0, fetchUrl.lastIndexOf('/'));

      const masterContent = await tempSession.fetchText(fetchUrl, retryOptions);
      const parsedMaster = HLS.parse(masterContent) as HLS.types.MasterPlaylist;
      const bestVariant = parsedMaster.variants?.[0];
      if (!bestVariant) {
        log.error({ vodId }, 'No variants found in Kick master playlist');
        throw new Error('No variants found in Kick master playlist');
      }

      const variantUrl = `${baseEndpoint}/${bestVariant.uri}`;
      baseURL = variantUrl.substring(0, variantUrl.lastIndexOf('/'));
      const variantM3u8String = await tempSession.fetchText(variantUrl, retryOptions);

      return { variantM3u8String, baseURL };
    } else {
      const response = await tempSession.fetchText(fetchUrl, retryOptions);

      baseURL = fetchUrl.substring(0, fetchUrl.lastIndexOf('/'));

      return { variantM3u8String: response, baseURL };
    }
  } finally {
    if (!session) {
      tempSession.close();
    }
  }
}
