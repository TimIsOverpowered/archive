import { requirePlatformConfig } from '../../config/types.ts';
import { PLATFORMS } from '../../types/platforms.ts';
import { toUtcDate, toUtcISO } from '../../utils/datetime.ts';
import { createErrorContext } from '../../utils/error.ts';
import { getLogger } from '../../utils/logger.ts';
import { retryWithBackoff } from '../../utils/retry.ts';
import type {
  PlatformStrategy,
  PlatformStreamStatus,
  PlatformVodMetadata,
  VodCreateData,
  VodUpdateData,
} from '../platforms/strategy.ts';
import {
  finalizeKickChapters,
  getKickStreamStatus,
  getLatestKickVodObject,
  getVod,
  listAllKickVods,
  resolveKickSourceUrl,
} from './index.ts';
export const strategy: PlatformStrategy<VodCreateData, VodUpdateData> = {
  async checkStreamStatus(ctx): Promise<PlatformStreamStatus | null> {
    const { config, platform } = ctx;

    const cfg = requirePlatformConfig(config, platform);
    if (!cfg) return null;

    const streamStatus = await getKickStreamStatus(cfg.platformUsername, `kick-${cfg.platformUserId}`);

    if (streamStatus == null) {
      return null;
    }

    return {
      id: String(streamStatus.id),
      title: streamStatus.session_title ?? '',
      startedAt: toUtcISO(streamStatus.created_at),
      streamId: String(streamStatus.id),
      platformUserId: cfg.platformUserId,
      platformUsername: cfg.platformUsername,
    };
  },

  async fetchVodMetadata(vodId: string, ctx): Promise<PlatformVodMetadata | null> {
    const { config, platform } = ctx;

    const cfg = requirePlatformConfig(config, platform);
    if (!cfg) return null;

    const vodData = await getVod(cfg.platformUsername, vodId, `kick-${cfg.platformUserId}`);

    // Kick no longer returns a playable `source`; resolve the real variant
    // playlist URL via the playback API (returns null when not resolvable yet).
    const sourceUrl = await resolveKickSourceUrl(vodData);

    return {
      id: `${vodData.id}`,
      title: vodData.session_title ?? '',
      createdAt: toUtcISO(vodData.created_at),
      duration: Math.floor(Number(vodData.duration) / 1000),
      streamId: `${vodData.id}`,
      sourceUrl,
    };
  },

  async listChannelVods(ctx): Promise<PlatformVodMetadata[]> {
    const { config, platform } = ctx;

    const cfg = requirePlatformConfig(config, platform);
    if (!cfg) return [];

    const vods = await listAllKickVods(cfg.platformUsername, `kick-${cfg.platformUserId}`);

    // Kick returns newest-first; reverse so backfill starts from the oldest VOD.
    // sourceUrl is intentionally left unset: the archived download path resolves
    // it on demand (see runVodDownload) so we don't call the playback API for
    // every listed VOD up front.
    return vods
      .slice()
      .reverse()
      .map((vod) => ({
        id: `${vod.id}`,
        title: vod.session_title ?? '',
        createdAt: toUtcISO(vod.created_at),
        duration: Math.floor(Number(vod.duration) / 1000),
        streamId: `${vod.id}`,
      }));
  },

  async fetchVodObjectForLiveStream(streamId: string, ctx): Promise<PlatformVodMetadata | null> {
    const { config, platform } = ctx;

    const cfg = requirePlatformConfig(config, platform);
    if (!cfg) return null;

    const vodObject = await getLatestKickVodObject(
      cfg.platformUsername,
      streamId,
      cfg.platformUserId,
      `kick-${cfg.platformUserId}`
    );

    if (!vodObject) {
      return null;
    }

    // Kick no longer returns a playable `source`; resolve the real variant
    // playlist URL via the playback API. May be null if not resolvable yet —
    // the live poll loop re-resolves on demand as a fallback.
    const sourceUrl = await resolveKickSourceUrl(vodObject);

    return {
      id: String(vodObject.id),
      title: vodObject.session_title ?? '',
      createdAt: toUtcISO(vodObject.created_at),
      duration: 0,
      streamId,
      sourceUrl,
    };
  },

  createVodData(meta: PlatformVodMetadata): VodCreateData {
    return {
      platform_vod_id: meta.id,
      title: meta.title === '' ? null : (meta.title ?? ''),
      created_at: toUtcISO(meta.createdAt),
      duration: meta.duration,
      platform_stream_id: meta.streamId ?? null,
      platform: PLATFORMS.KICK,
      is_live: false,
    };
  },

  updateVodData(meta: PlatformVodMetadata): VodUpdateData {
    return {
      platform_vod_id: meta.id,
      title: meta.title === '' ? null : (meta.title ?? ''),
      created_at: toUtcDate(meta.createdAt),
      duration: meta.duration,
      platform_stream_id: meta.streamId,
    };
  },

  async finalizeChapters(ctx, dbId, vodId, finalDurationSeconds): Promise<void> {
    try {
      await retryWithBackoff(
        async () => {
          await finalizeKickChapters({ tenantId: ctx.tenantId, config: ctx.config }, dbId, vodId, finalDurationSeconds);
        },
        { attempts: 3, baseDelayMs: 1000, maxDelayMs: 10000 }
      );
    } catch (error) {
      getLogger().error(createErrorContext(error, { vodId }), 'Failed to finalize Kick chapters');
    }
  },
};
