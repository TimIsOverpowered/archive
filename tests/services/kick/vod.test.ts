import { strict as assert } from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';
import { VodNotFoundError } from '../../../src/utils/domain-errors.ts';
import { HttpError } from '../../../src/utils/http-error.ts';
import type { KickVod } from '../../../src/services/kick/vod.ts';

// Dashed UUID form, as it appears in kick.com/{channel}/videos/{uuid} URLs.
const NEW_UUID = '01a4f0c2-e8b4-7c9d-1f2a-3b4c5d6e7f80';
const MANIFEST_URL = 'https://web.kick.com/api/v1/stream/manifest.m3u8?init=eyJhbGciOiJIUzI1NiJ9.fake';
const VARIANT_1080 = 'https://stream.kick.com/media/hls/1080p60/playlist.m3u8';
const VARIANT_720 = 'https://stream.kick.com/media/hls/720p60/playlist.m3u8';

const MASTER_PLAYLIST = [
  '#EXTM3U',
  `#EXT-X-STREAM-INF:BANDWIDTH=16000000,RESOLUTION=1920x1080,FRAME-RATE=60.000`,
  VARIANT_1080,
  `#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1280x720,FRAME-RATE=60.000`,
  VARIANT_720,
  '',
].join('\n');

function makeVod(overrides: Partial<KickVod> = {}): KickVod {
  return {
    id: 141767429,
    slug: 'test-vod',
    channel_id: 99689,
    created_at: '2026-12-03T20:00:20Z',
    session_title: 'Test VOD',
    is_live: false,
    risk_level_id: 1,
    start_time: '2026-12-03 20:00:20',
    source: '',
    twitch_channel: null,
    duration: 3600000,
    language: 'en',
    is_mature: false,
    viewer_count: 0,
    tags: null,
    thumbnail: null,
    views: 100,
    video: {
      id: 137465191,
      live_stream_id: 141767429,
      slug: null,
      thumb: null,
      s3: null,
      trading_platform_id: null,
      created_at: '2026-12-03T20:00:20Z',
      updated_at: '2026-12-03T20:00:20Z',
      uuid: 'legacy-v4-uuid-that-playback-rejects',
      views: 100,
      deleted_at: null,
      is_pruned: false,
      is_private: false,
      status: 'finished',
    },
    categories: null,
    ...overrides,
  };
}

function webVideoList(startTimes: string[]): { data: Array<{ id: string; start_time: string }> } {
  return {
    data: startTimes.map((start_time) => ({
      id: start_time === '2026-12-03T20:00:20Z' ? NEW_UUID : `uuid-for-${start_time}`,
      start_time,
    })),
  };
}

const mockRequest: any = mock.fn();

mock.module('../../../src/utils/http-client.js', {
  namedExports: {
    request: mockRequest,
    safeRequest: async () => ({}),
    segmentDownloadAgent: {},
  },
});

// Mutable v2-list response for getVod tests (read through the closure).
let flareResult: { success: boolean; data: unknown } = { success: true, data: [] };

mock.module('../../../src/utils/flaresolverr-client.js', {
  namedExports: {
    fetchUrl: async () => flareResult,
  },
});

const { resolveKickSourceUrl, getVod } = await import('../../../src/services/kick/vod.ts');

const WEB_LIST_URL_MATCH = /\/api\/v1\/channels\/\d+\/videos$/;
const PLAYBACK_URL_MATCH = /\/api\/v1\/stream\/[^/]+\/playback$/;
const MANIFEST_URL_MATCH = /manifest\.m3u8/;

function resetRequest(): void {
  mockRequest.mock.resetCalls();
  // Default: a fully working chain.
  mockRequest.mock.mockImplementation(async (url: string) => {
    if (PLAYBACK_URL_MATCH.test(url)) {
      return { playback_url: { vod: MANIFEST_URL, live: null, dvr: null } };
    }
    if (MANIFEST_URL_MATCH.test(url)) {
      return MASTER_PLAYLIST;
    }
    if (WEB_LIST_URL_MATCH.test(url)) {
      return webVideoList(['2026-12-03T20:00:20Z', '2026-12-02T18:00:00Z']);
    }
    throw new Error(`Unexpected URL in resolveKickSourceUrl test: ${url}`);
  });
}

describe('resolveKickSourceUrl', () => {
  it('returns the best variant URL from the master playlist on the happy path', async () => {
    resetRequest();

    const result = await resolveKickSourceUrl(makeVod());

    assert.equal(result, VARIANT_1080);
    assert.equal(mockRequest.mock.callCount(), 3);
  });

  it('bridges the v2 start_time (space form) to the v1 WebVideo list (ISO form)', async () => {
    resetRequest();

    // vod.start_time uses the space form; the list uses the ISO form.
    const result = await resolveKickSourceUrl(makeVod({ start_time: '2026-12-03 20:00:20' }));

    assert.equal(result, VARIANT_1080);
  });

  it('returns null when the VOD is not in the WebVideo list (transient)', async () => {
    resetRequest();
    mockRequest.mock.mockImplementation(async (url: string) => {
      if (WEB_LIST_URL_MATCH.test(url)) {
        // No entry matching our start_time.
        return webVideoList(['2026-12-01T00:00:00Z']);
      }
      throw new Error('should not reach playback or manifest');
    });

    const result = await resolveKickSourceUrl(makeVod());

    assert.equal(result, null);
    assert.equal(mockRequest.mock.callCount(), 1);
  });

  it('throws VodNotFoundError when the playback API returns 404', async () => {
    resetRequest();
    mockRequest.mock.mockImplementation(async (url: string) => {
      if (PLAYBACK_URL_MATCH.test(url)) {
        throw new HttpError(404, 'HTTP 404: Not Found');
      }
      if (WEB_LIST_URL_MATCH.test(url)) {
        return webVideoList(['2026-12-03T20:00:20Z']);
      }
      throw new Error('should not reach manifest');
    });

    await assert.rejects(resolveKickSourceUrl(makeVod()), (err: unknown) => err instanceof VodNotFoundError);
  });

  it('returns null when the playback response has no vod playback_url', async () => {
    resetRequest();
    mockRequest.mock.mockImplementation(async (url: string) => {
      if (PLAYBACK_URL_MATCH.test(url)) {
        return { playback_url: { vod: '', live: null, dvr: null } };
      }
      if (WEB_LIST_URL_MATCH.test(url)) {
        return webVideoList(['2026-12-03T20:00:20Z']);
      }
      throw new Error('should not reach manifest');
    });

    const result = await resolveKickSourceUrl(makeVod());

    assert.equal(result, null);
  });

  it('returns null when the master playlist has no variants', async () => {
    resetRequest();
    mockRequest.mock.mockImplementation(async (url: string) => {
      if (MANIFEST_URL_MATCH.test(url)) {
        return '#EXTM3U\n';
      }
      if (PLAYBACK_URL_MATCH.test(url)) {
        return { playback_url: { vod: MANIFEST_URL } };
      }
      if (WEB_LIST_URL_MATCH.test(url)) {
        return webVideoList(['2026-12-03T20:00:20Z']);
      }
      throw new Error('unreachable');
    });

    const result = await resolveKickSourceUrl(makeVod());

    assert.equal(result, null);
  });

  it('returns null (does not throw) on a transient non-404 failure', async () => {
    resetRequest();
    mockRequest.mock.mockImplementation(async (url: string) => {
      if (WEB_LIST_URL_MATCH.test(url)) {
        throw new HttpError(500, 'HTTP 500: Internal Server Error');
      }
      throw new Error('unreachable');
    });

    const result = await resolveKickSourceUrl(makeVod());

    assert.equal(result, null);
  });

  it('returns null when the WebVideo list data is not an array', async () => {
    resetRequest();
    mockRequest.mock.mockImplementation(async (url: string) => {
      if (WEB_LIST_URL_MATCH.test(url)) {
        return { data: null };
      }
      throw new Error('unreachable');
    });

    const result = await resolveKickSourceUrl(makeVod());

    assert.equal(result, null);
  });
});

describe('getVod', () => {
  beforeEach(() => {
    mockRequest.mock.resetCalls();
    // Default: the numeric path must not touch the v1 API at all.
    mockRequest.mock.mockImplementation(async (url: string) => {
      throw new Error(`request() should not be called in this test: ${url}`);
    });
    flareResult = { success: true, data: [makeVod()] };
  });

  it('returns the VOD for a numeric platform id without calling the v1 API', async () => {
    const vod = await getVod('testchannel', '141767429');

    assert.equal(vod.id, 141767429);
    assert.equal(mockRequest.mock.callCount(), 0);
  });

  it('throws VodNotFoundError for a numeric id that is not in the list', async () => {
    flareResult = { success: true, data: [makeVod({ id: 999 })] };

    await assert.rejects(getVod('testchannel', '141767429'), (err: unknown) => err instanceof VodNotFoundError);
    assert.equal(mockRequest.mock.callCount(), 0);
  });

  it('bridges a UUID (kick.com URL form) to the numeric v2 entry via start_time', async () => {
    // The v1 list maps NEW_UUID to 2026-12-03T20:00:20Z — the ISO form of
    // makeVod()'s space-form start_time.
    mockRequest.mock.mockImplementation(async (url: string) => {
      if (WEB_LIST_URL_MATCH.test(url)) {
        assert.ok(url.includes('/channels/99689/videos'), 'bridges via the channel_id from the v2 list');
        return webVideoList(['2026-12-03T20:00:20Z']);
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const vod = await getVod('testchannel', NEW_UUID);

    assert.equal(vod.id, 141767429);
    assert.equal(mockRequest.mock.callCount(), 1);
  });

  it('throws VodNotFoundError when the UUID is not in the WebVideo list', async () => {
    mockRequest.mock.mockImplementation(async () => webVideoList(['2026-12-01T00:00:00Z']));

    await assert.rejects(getVod('testchannel', NEW_UUID), (err: unknown) => err instanceof VodNotFoundError);
  });

  it('throws VodNotFoundError when the UUID bridges to no v2 entry (start_time mismatch)', async () => {
    mockRequest.mock.mockImplementation(async () => ({
      data: [{ id: NEW_UUID, start_time: '2020-01-01T00:00:00Z' }],
    }));

    await assert.rejects(getVod('testchannel', NEW_UUID), (err: unknown) => err instanceof VodNotFoundError);
  });

  it('throws VodNotFoundError for a non-numeric, non-UUID id without calling the v1 API', async () => {
    await assert.rejects(getVod('testchannel', 'not-a-valid-id'), (err: unknown) => err instanceof VodNotFoundError);
    assert.equal(mockRequest.mock.callCount(), 0);
  });

  it('throws VodNotFoundError for a UUID when the v2 list is empty (no channel_id to bridge with)', async () => {
    flareResult = { success: true, data: [] };

    await assert.rejects(getVod('testchannel', NEW_UUID), (err: unknown) => err instanceof VodNotFoundError);
    assert.equal(mockRequest.mock.callCount(), 0);
  });

  it('propagates transient v1 list failures instead of masking them as not-found', async () => {
    mockRequest.mock.mockImplementation(async () => {
      throw new HttpError(500, 'HTTP 500: Internal Server Error');
    });

    await assert.rejects(getVod('testchannel', NEW_UUID), (err: unknown) => err instanceof HttpError);
  });
});
