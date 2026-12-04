import HLS from 'hls-parser';
import { Kick } from '../../constants.ts';
import { VodNotFoundError } from '../../utils/domain-errors.ts';
import { extractErrorDetails } from '../../utils/error.ts';
import { fetchUrl } from '../../utils/flaresolverr-client.ts';
import { request } from '../../utils/http-client.ts';
import { HttpError } from '../../utils/http-error.ts';
import { childLogger } from '../../utils/logger.ts';

const log = childLogger({ module: 'kick-vod' });

export interface KickVod {
  id: number;
  slug: string | null;
  channel_id: number;
  created_at: string;
  session_title: string | null;
  is_live: boolean;
  risk_level_id: number | null;
  start_time: string | null;
  source: string | null;
  twitch_channel: string | null;
  duration: number;
  language: string | null;
  is_mature: boolean;
  viewer_count: number | null;
  tags: string[] | null;
  thumbnail: {
    src: string | null;
    srcset: string | null;
  } | null;
  views: number | null;
  video: {
    id: number;
    live_stream_id: number;
    slug: string | null;
    thumb: string | null;
    s3: string | null;
    trading_platform_id: number | null;
    created_at: string;
    updated_at: string;
    uuid: string;
    views: number;
    deleted_at: string | null;
    is_pruned: boolean;
    is_private: boolean;
    status: string;
  } | null;
  categories: Array<{
    id: number;
    category_id: number;
    name: string;
    slug: string;
    tags: string[];
    description: string | null;
    deleted_at: string | null;
    is_mature: boolean;
    is_promoted: boolean;
    viewers: number;
    is_fallback: boolean;
    banner: {
      responsive: string | null;
      url: string | null;
    } | null;
  }> | null;
}

/**
 * A VOD item from Kick's Web API (v1) "WebVideo" list. Its `id` is the
 * new-format (v7) UUID required by the stream playback endpoint, which the
 * v2 list's `video.uuid` does not satisfy.
 */
export interface KickWebVideo {
  id: string;
  start_time: string;
  end_time?: string | null;
  duration?: number | null;
  title?: string | null;
  is_live?: boolean;
  status?: string;
  channel?: { id: number; slug?: string; username?: string } | null;
}

/** Normalise a Kick start_time so v2 (`2026-12-03 20:00:20`) and v1 (`2026-12-03T20:00:20Z`) forms compare equal. */
function normalizeKickStartTime(value: string | null | undefined): string {
  if (value == null) return '';
  return value.replace(' ', 'T').replace(/Z$/, '');
}

/** Generic UUID shape — Kick VOD page URLs use the new-format (v7) UUID here. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface KickPlaybackUrl {
  vod?: string | null;
  live?: string | null;
  dvr?: string | null;
  [key: string]: unknown;
}

interface KickPlaybackResponse {
  playback_url?: KickPlaybackUrl | null;
  video_session?: Record<string, unknown> | null;
}

/**
 * Fetch a channel's full archived VOD list from the Kick videos endpoint.
 * Returns the list in the platform's native order (newest-first).
 */
export async function listAllKickVods(channelName: string, sessionId?: string): Promise<KickVod[]> {
  const result = await fetchUrl<KickVod[]>(`${Kick.API_BASE}/api/v2/channels/${channelName}/videos`, { sessionId });

  if (!result.success) {
    throw new Error('Failed to load Kick videos API after retries');
  }

  if (!Array.isArray(result.data)) {
    return [];
  }

  return result.data;
}

/**
 * Fetch a single archived VOD by its numeric platform ID. Also accepts the
 * new-format (v7) UUID from a `kick.com/{channel}/videos/{uuid}` URL: Kick's
 * web API identifies VODs by UUID while the legacy v2 list only exposes
 * numeric ids, so a UUID is bridged via the v1 WebVideo list
 * (UUID -> start_time -> numeric v2 entry). Throws `VodNotFoundError` when
 * neither form matches.
 */
export async function getVod(channelName: string, vodId: string, sessionId?: string): Promise<KickVod> {
  const result = await fetchUrl<KickVod[]>(`${Kick.API_BASE}/api/v2/channels/${channelName}/videos`, { sessionId });

  if (!result.success) {
    throw new Error('Failed to load Kick videos API after retries');
  }

  const dataArray = result.data;

  if (!Array.isArray(dataArray)) {
    throw new VodNotFoundError(vodId, 'kick api response');
  }

  const numericId = Number(vodId);
  const video = dataArray.find((v): v is KickVod => {
    if (typeof v !== 'object') return false;
    return v.id === numericId;
  });

  if (video != null) {
    return video;
  }

  if (!Number.isNaN(numericId)) {
    // Numeric id that simply isn't in the list — no UUID fallback to try.
    throw new VodNotFoundError(vodId, 'kick api');
  }

  // Not a number: only worth bridging if it actually looks like a UUID.
  if (!UUID_RE.test(vodId)) {
    throw new VodNotFoundError(vodId, 'kick api');
  }

  const channelId = dataArray[0]?.channel_id;
  if (channelId == null) {
    throw new VodNotFoundError(vodId, 'kick api');
  }

  const webResult = await request<{ data: KickWebVideo[] }>(
    `${Kick.WEB_API_BASE}/api/v1/channels/${channelId}/videos`,
    { timeoutMs: Kick.API_TIMEOUT_MS }
  );

  const webList = Array.isArray(webResult.data) ? webResult.data : [];
  const webVideo = webList.find((w) => w.id === vodId);

  if (webVideo == null) {
    throw new VodNotFoundError(vodId, 'kick api');
  }

  const startKey = normalizeKickStartTime(webVideo.start_time);
  const bridged = dataArray.find((v) => normalizeKickStartTime(v.start_time) === startKey);

  if (bridged == null) {
    throw new VodNotFoundError(vodId, 'kick api');
  }

  log.info({ vodId, numericVodId: bridged.id }, 'Bridged Kick VOD UUID to numeric id via WebVideo list');
  return bridged;
}

/**
 * Resolve the stable HLS variant playlist URL for a Kick VOD via the stream
 * playback API.
 *
 * The v2 list no longer returns a playable `source`, and its `video.uuid` is
 * the legacy format the playback API rejects. So we bridge to the new-format
 * UUID using Kick's v1 WebVideo list (matched by normalised start_time), call
 * the playback endpoint, and return the best variant URL from the master
 * playlist it yields.
 *
 * Returns `null` when a URL cannot be determined right now (e.g. the VOD is
 * not yet in the WebVideo list, or a transient API failure) so callers can
 * retry. Throws `VodNotFoundError` when the playback API reports the VOD is
 * gone (deleted/pruned).
 */
export async function resolveKickSourceUrl(vod: KickVod): Promise<string | null> {
  const channelId = vod.channel_id;
  const startKey = normalizeKickStartTime(vod.start_time);

  try {
    // 1. Bridge v2 -> v1 WebVideo to obtain the new-format UUID.
    const webResult = await request<{ data: KickWebVideo[] }>(
      `${Kick.WEB_API_BASE}/api/v1/channels/${channelId}/videos`,
      { timeoutMs: Kick.API_TIMEOUT_MS }
    );

    const webList = Array.isArray(webResult.data) ? webResult.data : [];
    const match = webList.find((w) => normalizeKickStartTime(w.start_time) === startKey);

    if (match == null) {
      log.warn({ vodId: vod.id, channelId, startKey }, 'Kick VOD not found in WebVideo list');
      return null;
    }

    // 2. Ask the playback API for the VOD manifest URL.
    let playback: KickPlaybackResponse;
    try {
      playback = await request<KickPlaybackResponse>(`${Kick.WEB_API_BASE}/api/v1/stream/${match.id}/playback`, {
        method: 'POST',
        headers: { Origin: 'https://kick.com', Referer: 'https://kick.com/' },
        body: {
          video_player: { player: {} },
          video_session: {},
          user_session: { non_personalised_ads: true },
        },
        timeoutMs: Kick.API_TIMEOUT_MS,
      });
    } catch (error) {
      if (error instanceof HttpError && error.statusCode === 404) {
        throw new VodNotFoundError(String(vod.id), 'kick playback api');
      }
      throw error;
    }

    const manifestUrl = playback.playback_url?.vod ?? null;
    if (manifestUrl == null || manifestUrl === '') {
      log.warn({ vodId: vod.id, webVideoId: match.id }, 'No vod playback_url in Kick playback response');
      return null;
    }

    // 3. Fetch the (tokenised) master playlist and pick the best variant.
    //    The variant URL itself is untokenised and stable, so it is safe to
    //    persist on the job / replay loop.
    const masterContent = await request(manifestUrl, { responseType: 'text', timeoutMs: Kick.API_TIMEOUT_MS });
    const parsed = HLS.parse(masterContent) as HLS.types.MasterPlaylist;
    const bestVariant = parsed.variants?.[0];

    if (bestVariant == null || bestVariant.uri == null || bestVariant.uri === '') {
      log.warn({ vodId: vod.id }, 'No video variants found in Kick master playlist');
      return null;
    }

    log.debug({ vodId: vod.id, webVideoId: match.id }, 'Resolved Kick source URL via playback API');
    return bestVariant.uri;
  } catch (error) {
    if (error instanceof VodNotFoundError) {
      throw error;
    }
    const details = extractErrorDetails(error);
    log.warn({ vodId: vod.id, channelId, ...details }, 'Failed to resolve Kick source URL via playback API');
    return null;
  }
}
