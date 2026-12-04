import type { TenantConfig } from '../../config/types.ts';
import { Twitch } from '../../constants.ts';
import { getVod as getKickVod, resolveKickSourceUrl } from '../../services/kick/index.ts';
import { getVodTokenSig } from '../../services/twitch/index.ts';
import { PLATFORMS, type Platform } from '../../types/platforms.ts';
import { ConfigNotConfiguredError } from '../../utils/domain-errors.ts';
import { request } from '../../utils/http-client.ts';
import type { AppLogger } from '../../utils/logger.ts';
import { convertHlsToMp4, detectFmp4FromPlaylist } from '../utils/ffmpeg.ts';

export interface VodDownloadResult {
  finalPath: string;
}

export async function downloadVodWithFfmpeg(
  platform: Platform,
  vodId: string,
  finalPath: string,
  config: TenantConfig,
  log: AppLogger,
  opts: { messageId: string | null; updateProgress: (pct: number, ffmpegCmd?: string) => void }
): Promise<VodDownloadResult> {
  log.info({ vodId, platform, method: 'ffmpeg' }, 'Starting ffmpeg download');

  if (platform === PLATFORMS.KICK) {
    await downloadKickVodWithFfmpeg(vodId, finalPath, config, log, opts);
  } else if (platform === PLATFORMS.TWITCH) {
    await downloadTwitchVodWithFfmpeg(vodId, finalPath, config, log, opts);
  } else {
    throw new Error(`Unsupported platform: ${String(platform)}`);
  }

  log.info({ vodId, platform }, 'ffmpeg download completed');
  return { finalPath };
}

async function downloadKickVodWithFfmpeg(
  vodId: string,
  finalPath: string,
  config: TenantConfig,
  log: AppLogger,
  opts: { messageId: string | null; updateProgress: (pct: number, ffmpegCmd?: string) => void }
): Promise<void> {
  const username = config.kick?.username;

  if (username == null || username === '') {
    throw new ConfigNotConfiguredError(`Kick username for ${config.id}`);
  }

  const vodMetadata = await getKickVod(username, vodId, `kick-${config.kick?.id ?? ''}`);

  // Kick no longer returns a playable `source` field; resolve the stable
  // variant playlist URL via the playback API (same resolver the HLS path uses).
  const m3u8Url = await resolveKickSourceUrl(vodMetadata);

  if (m3u8Url == null || m3u8Url === '') {
    throw new Error('Failed to resolve Kick VOD source URL for ffmpeg download');
  }

  let kickFfmpegCmd: string | undefined;
  await convertHlsToMp4(m3u8Url, finalPath, {
    vodId: vodId,
    isFmp4: false,
    onProgress: (percent) => {
      const cmd = kickFfmpegCmd;
      opts.updateProgress(percent, cmd);
    },
    onStart: (cmd) => {
      kickFfmpegCmd = cmd;
    },
  });

  log.info({ vodId }, 'Downloaded VOD');
}

async function downloadTwitchVodWithFfmpeg(
  vodId: string,
  finalPath: string,
  config: TenantConfig,
  log: AppLogger,
  opts: { messageId: string | null; updateProgress: (pct: number, ffmpegCmd?: string) => void }
): Promise<void> {
  const tenantId = config.id;

  const tokenSig = await getVodTokenSig(vodId, tenantId);

  if (tokenSig == null) {
    throw new Error(`Failed to get token/sig for ${vodId}`);
  }

  const p = Math.floor(Math.random() * 9000000) + 1000000;
  const m3u8Url = `${Twitch.USHER_V2_BASE_URL}/${vodId}.m3u8?allow_source=true&player=mediaplayer&include_unavailable=true&supported_codecs=av1,h264,hevc&playlist_include_framerate=true&nauthsig=${tokenSig.signature}&nauth=${tokenSig.value}&platform=web&p=${p}&transcode_mode=cbr_v1`;

  const m3u8Content = await request(m3u8Url, {
    responseType: 'text',
    timeoutMs: 30000,
  });
  const isFmp4 = detectFmp4FromPlaylist(m3u8Content);

  let twitchFfmpegCmd: string | undefined;
  await convertHlsToMp4(m3u8Url, finalPath, {
    vodId,
    isFmp4,
    onProgress: (percent) => {
      const cmd = twitchFfmpegCmd;
      opts.updateProgress(percent, cmd);
    },
    onStart: (cmd) => {
      twitchFfmpegCmd = cmd;
    },
  });

  log.info({ vodId }, 'Downloaded VOD');
}
