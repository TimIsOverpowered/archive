import { strict as assert } from 'node:assert';
import fsPromises from 'node:fs/promises';
import { describe, it } from 'node:test';
import type HLS from 'hls-parser';
import { HttpError } from '../../../src/utils/http-error.ts';
import type { AppLogger } from '../../../src/utils/logger.ts';
import {
  buildTwitchVariantCandidates,
  cleanupOrphanedTmpFiles,
  fetchFirstAvailableVariant,
  isSegmentUnavailableError,
  localizeM3u8,
  localSegmentName,
  resolveSegmentUrl,
  trySegmentCandidates,
} from '../../../src/workers/vod/hls-utils.ts';

describe('cleanupOrphanedTmpFiles', () => {
  it('should not throw when directory is empty', async () => {
    const mockReaddir = fsPromises.readdir;
    const files: string[] = [];

    (fsPromises as any).readdir = async () => files;

    const mockLog = {
      debug: () => {},
      warn: () => {},
    };

    await assert.doesNotReject(cleanupOrphanedTmpFiles('/tmp/test-vod', mockLog as any));

    (fsPromises as any).readdir = mockReaddir;
  });

  it('should remove .tmp files', async () => {
    const mockReaddir = fsPromises.readdir;
    const mockUnlink = fsPromises.unlink;
    const removedFiles: string[] = [];

    (fsPromises as any).readdir = async () => ['segment1.ts', 'segment2.tmp', 'playlist.m3u8', 'data.tmp'];
    (fsPromises as any).unlink = async (path: string) => {
      if (path.endsWith('.tmp')) {
        removedFiles.push(path);
      }
    };

    const mockLog = {
      debug: () => {},
      warn: () => {},
    };

    await cleanupOrphanedTmpFiles('/tmp/test-vod', mockLog as any);

    assert.strictEqual(removedFiles.length, 2);
    assert.ok(removedFiles.some((f) => f.includes('segment2.tmp')));
    assert.ok(removedFiles.some((f) => f.includes('data.tmp')));

    (fsPromises as any).readdir = mockReaddir;
    (fsPromises as any).unlink = mockUnlink;
  });

  it('should skip non-.tmp files', async () => {
    const mockReaddir = fsPromises.readdir;
    const mockUnlink = fsPromises.unlink;
    let unlinkCalled = false;

    (fsPromises as any).readdir = async () => ['segment1.ts', 'playlist.m3u8'];
    (fsPromises as any).unlink = async () => {
      unlinkCalled = true;
    };

    const mockLog = {
      debug: () => {},
      warn: () => {},
    };

    await cleanupOrphanedTmpFiles('/tmp/test-vod', mockLog as any);

    assert.strictEqual(unlinkCalled, false);

    (fsPromises as any).readdir = mockReaddir;
    (fsPromises as any).unlink = mockUnlink;
  });

  it('should handle unlink errors gracefully', async () => {
    const mockReaddir = fsPromises.readdir;
    const mockUnlink = fsPromises.unlink;
    let warnCalled = false;

    (fsPromises as any).readdir = async () => ['segment.tmp'];
    (fsPromises as any).unlink = async () => {
      throw new Error('Permission denied');
    };

    const mockLog = {
      debug: () => {},
      warn: (ctx: any) => {
        warnCalled = true;
        assert.ok(ctx.error);
      },
    };

    await cleanupOrphanedTmpFiles('/tmp/test-vod', mockLog as any);

    assert.strictEqual(warnCalled, true);

    (fsPromises as any).readdir = mockReaddir;
    (fsPromises as any).unlink = mockUnlink;
  });

  it('should handle directory read errors gracefully', async () => {
    const mockReaddir = fsPromises.readdir;
    let warnCalled = false;

    (fsPromises as any).readdir = async () => {
      throw new Error('ENOENT');
    };

    const mockLog = {
      debug: () => {},
      warn: (ctx: any) => {
        warnCalled = true;
        assert.ok(ctx.error);
      },
    };

    await cleanupOrphanedTmpFiles('/nonexistent-directory', mockLog as any);

    assert.strictEqual(warnCalled, true);

    (fsPromises as any).readdir = mockReaddir;
  });

  it('should only clean .tmp files, not .tmp.bak or other extensions', async () => {
    const mockReaddir = fsPromises.readdir;
    const mockUnlink = fsPromises.unlink;
    const removedFiles: string[] = [];

    (fsPromises as any).readdir = async () => ['file.tmp', 'file.tmp.bak', 'file.backup.tmp.old'];
    (fsPromises as any).unlink = async (path: string) => {
      if (path.endsWith('.tmp')) {
        removedFiles.push(path);
      }
    };

    const mockLog = {
      debug: () => {},
      warn: () => {},
    };

    await cleanupOrphanedTmpFiles('/tmp/test-vod', mockLog as any);

    assert.strictEqual(removedFiles.length, 1);
    assert.ok(removedFiles[0]?.endsWith('.tmp'));

    (fsPromises as any).readdir = mockReaddir;
    (fsPromises as any).unlink = mockUnlink;
  });

  it('should log debug message for each cleaned file', async () => {
    const mockReaddir = fsPromises.readdir;
    const mockUnlink = fsPromises.unlink;
    const debugMessages: string[] = [];

    (fsPromises as any).readdir = async () => ['segment.tmp'];
    (fsPromises as any).unlink = async () => {};

    const mockLog = {
      debug: (_ctx: unknown, msg: string) => {
        debugMessages.push(msg);
      },
      warn: () => {},
    };

    await cleanupOrphanedTmpFiles('/tmp/test-vod', mockLog as any);

    assert.ok(debugMessages.some((m) => m.includes('Cleaned up orphaned')));

    (fsPromises as any).readdir = mockReaddir;
    (fsPromises as any).unlink = mockUnlink;
  });
});

describe('buildTwitchVariantCandidates', () => {
  it('should only return the listed chunked variant and the 1080p transcode', () => {
    const hash = '6f30d0199276004cf00a_pokelawls_321334694874_1788878469';
    const base = `https://d1m7jfoe9zdc1j.cloudfront.net/${hash}`;
    const suffix = 'index-muted-JD921S70JZ.m3u8';

    const variants = [
      { uri: `${base}/chunked/${suffix}`, resolution: { width: 2560, height: 1440 } },
      { uri: `${base}/1080p60/${suffix}`, resolution: { width: 1920, height: 1080 } },
      { uri: `${base}/720p60/${suffix}`, resolution: { width: 1280, height: 720 } },
      { uri: `${base}/480p30/${suffix}`, resolution: { width: 852, height: 480 } },
    ] as unknown as HLS.types.Variant[];

    const candidates = buildTwitchVariantCandidates(variants);

    assert.deepEqual(candidates, [`${base}/chunked/${suffix}`, `${base}/1080p60/${suffix}`]);
  });

  it('should derive the chunked URL from the first variant and include only 1080p as fallback', () => {
    const hash = 'b7296bfc5d0b623ebf9c_pokelawls_321093354201_1787951067';
    const base = `https://d1m7jfoe9zdc1j.cloudfront.net/${hash}`;
    const suffix = 'index-muted-W8LY749YU8.m3u8';

    const variants = [
      { uri: `${base}/1080p60/${suffix}`, resolution: { width: 1920, height: 1080 } },
      { uri: `${base}/720p60/${suffix}`, resolution: { width: 1280, height: 720 } },
    ] as unknown as HLS.types.Variant[];

    const candidates = buildTwitchVariantCandidates(variants);

    assert.deepEqual(candidates, [`${base}/chunked/${suffix}`, `${base}/1080p60/${suffix}`]);
  });

  it('should only return the chunked variant when no 1080p transcode is present', () => {
    const variants = [
      { uri: 'https://cdn.example.com/vod/chunked/index.m3u8', resolution: { width: 2560, height: 1440 } },
      { uri: 'https://cdn.example.com/vod/720p60/index.m3u8', resolution: { width: 1280, height: 720 } },
    ] as unknown as HLS.types.Variant[];

    const candidates = buildTwitchVariantCandidates(variants);

    assert.deepEqual(candidates, ['https://cdn.example.com/vod/chunked/index.m3u8']);
  });

  it('should deduplicate and skip empty URIs', () => {
    const variants = [
      { uri: 'https://cdn.example.com/vod/chunked/index.m3u8', resolution: { width: 2560, height: 1440 } },
      { uri: 'https://cdn.example.com/vod/1080p60/index.m3u8', resolution: { width: 1920, height: 1080 } },
      { uri: 'https://cdn.example.com/vod/1080p60/index.m3u8', resolution: { width: 1920, height: 1080 } },
      { uri: '' },
    ] as unknown as HLS.types.Variant[];

    const candidates = buildTwitchVariantCandidates(variants);

    assert.deepEqual(candidates, [
      'https://cdn.example.com/vod/chunked/index.m3u8',
      'https://cdn.example.com/vod/1080p60/index.m3u8',
    ]);
  });
});

describe('fetchFirstAvailableVariant', () => {
  const mockLog = { debug: () => {}, warn: () => {}, error: () => {} } as unknown as AppLogger;

  it('should fall back to the next variant when the chunked one 403s', async () => {
    const candidates = [
      'https://cdn.example.com/vod/chunked/index.m3u8',
      'https://cdn.example.com/vod/1080p60/index.m3u8',
    ];
    const calls: string[] = [];

    const fetchVariant = async (url: string) => {
      calls.push(url);
      if (url.includes('chunked')) throw new HttpError(403, 'HTTP 403: ');
      return 'MEDIA_PLAYLIST';
    };

    const result = await fetchFirstAvailableVariant(candidates, fetchVariant, mockLog, 'vod123');

    assert.equal(result.variantM3u8String, 'MEDIA_PLAYLIST');
    assert.equal(result.baseURL, 'https://cdn.example.com/vod/1080p60');
    assert.deepEqual(calls, [
      'https://cdn.example.com/vod/chunked/index.m3u8',
      'https://cdn.example.com/vod/1080p60/index.m3u8',
    ]);
  });

  it('should return the first candidate when it succeeds', async () => {
    const candidates = [
      'https://cdn.example.com/vod/chunked/index.m3u8',
      'https://cdn.example.com/vod/1080p60/index.m3u8',
    ];
    const calls: string[] = [];

    const fetchVariant = async (url: string) => {
      calls.push(url);
      return 'CHUNKED_PLAYLIST';
    };

    const result = await fetchFirstAvailableVariant(candidates, fetchVariant, mockLog, 'vod123');

    assert.equal(result.variantM3u8String, 'CHUNKED_PLAYLIST');
    assert.equal(result.baseURL, 'https://cdn.example.com/vod/chunked');
    assert.deepEqual(calls, ['https://cdn.example.com/vod/chunked/index.m3u8']);
  });

  it('should rethrow non-403 errors without falling back', async () => {
    const candidates = [
      'https://cdn.example.com/vod/chunked/index.m3u8',
      'https://cdn.example.com/vod/1080p60/index.m3u8',
    ];
    const calls: string[] = [];

    const fetchVariant = async (url: string) => {
      calls.push(url);
      if (url.includes('chunked')) throw new HttpError(500, 'HTTP 500: ');
      return 'SHOULD_NOT_REACH';
    };

    await assert.rejects(
      fetchFirstAvailableVariant(candidates, fetchVariant, mockLog, 'vod123'),
      (err: unknown) => err instanceof HttpError && err.statusCode === 500
    );

    assert.deepEqual(calls, ['https://cdn.example.com/vod/chunked/index.m3u8']);
  });

  it('should throw the last 403 error when every candidate is unavailable', async () => {
    const candidates = [
      'https://cdn.example.com/vod/chunked/index.m3u8',
      'https://cdn.example.com/vod/1080p60/index.m3u8',
    ];
    const calls: string[] = [];

    const fetchVariant = async (url: string) => {
      calls.push(url);
      throw new HttpError(403, 'HTTP 403: ');
    };

    await assert.rejects(
      fetchFirstAvailableVariant(candidates, fetchVariant, mockLog, 'vod123'),
      (err: unknown) => err instanceof HttpError && err.statusCode === 403
    );

    assert.deepEqual(calls, [
      'https://cdn.example.com/vod/chunked/index.m3u8',
      'https://cdn.example.com/vod/1080p60/index.m3u8',
    ]);
  });
});

describe('isSegmentUnavailableError', () => {
  it('should return true for 403 and 404 HttpErrors', () => {
    assert.ok(isSegmentUnavailableError(new HttpError(403, 'HTTP 403: ')));
    assert.ok(isSegmentUnavailableError(new HttpError(404, 'HTTP 404: ')));
  });

  it('should return false for other HttpError statuses and non-HTTP errors', () => {
    assert.ok(!isSegmentUnavailableError(new HttpError(500, 'HTTP 500: ')));
    assert.ok(!isSegmentUnavailableError(new HttpError(429, 'HTTP 429: ')));
    assert.ok(!isSegmentUnavailableError(new Error('network unreachable')));
    assert.ok(!isSegmentUnavailableError('string error'));
  });

  it('should recognize status codes embedded in error messages', () => {
    assert.ok(isSegmentUnavailableError(new Error('Request failed with status 403')));
    assert.ok(isSegmentUnavailableError(new Error('Request failed with status 404')));
    assert.ok(!isSegmentUnavailableError(new Error('Request failed with status 500')));
  });
});

describe('trySegmentCandidates', () => {
  it('should return the first URI when it succeeds', async () => {
    const calls: string[] = [];

    const result = await trySegmentCandidates(['2214.ts', '2214-muted.ts'], async (uri) => {
      calls.push(uri);
    });

    assert.equal(result, '2214.ts');
    assert.deepEqual(calls, ['2214.ts']);
  });

  it('should fall back to the muted URI when the unmuted one 403s', async () => {
    const calls: string[] = [];
    const unavailable: string[] = [];

    const result = await trySegmentCandidates(
      ['2214.ts', '2214-muted.ts'],
      async (uri) => {
        calls.push(uri);
        if (uri === '2214.ts') throw new HttpError(403, 'HTTP 403: ');
      },
      (uri, error) => {
        unavailable.push(uri);
        assert.ok(error instanceof HttpError && error.statusCode === 403);
      }
    );

    assert.equal(result, '2214-muted.ts');
    assert.deepEqual(calls, ['2214.ts', '2214-muted.ts']);
    assert.deepEqual(unavailable, ['2214.ts']);
  });

  it('should fall back when the unmuted one 404s', async () => {
    const result = await trySegmentCandidates(['2214.ts', '2214-muted.ts'], async (uri) => {
      if (uri === '2214.ts') throw new HttpError(404, 'HTTP 404: ');
    });

    assert.equal(result, '2214-muted.ts');
  });

  it('should not fall back on non-403/404 errors', async () => {
    const calls: string[] = [];

    await assert.rejects(
      trySegmentCandidates(['2214.ts', '2214-muted.ts'], async (uri) => {
        calls.push(uri);
        if (uri === '2214.ts') throw new HttpError(500, 'HTTP 500: ');
      }),
      (err: unknown) => err instanceof HttpError && err.statusCode === 500
    );

    assert.deepEqual(calls, ['2214.ts']);
  });

  it('should throw the last error when every candidate is unavailable', async () => {
    await assert.rejects(
      trySegmentCandidates(['2214.ts', '2214-muted.ts'], async (uri) => {
        if (uri === '2214.ts') throw new HttpError(403, 'HTTP 403: ');
        throw new HttpError(404, 'HTTP 404: ');
      }),
      (err: unknown) => err instanceof HttpError && err.statusCode === 404
    );
  });
});

describe('resolveSegmentUrl', () => {
  it('should join relative URIs onto the base URL', () => {
    assert.equal(
      resolveSegmentUrl('https://stream.kick.com/media/hls/1080p60', '0.ts'),
      'https://stream.kick.com/media/hls/1080p60/0.ts'
    );
  });

  it('should not double a slash when the base already ends with one', () => {
    assert.equal(
      resolveSegmentUrl('https://stream.kick.com/media/hls/1080p60/', '0.ts'),
      'https://stream.kick.com/media/hls/1080p60/0.ts'
    );
  });

  it('should return absolute http URIs unchanged', () => {
    const uri = 'https://d1m7jfoe9zdc1j.cloudfront.net/media/hls/1080p60/0.ts';
    assert.equal(resolveSegmentUrl('https://stream.kick.com/media/hls', uri), uri);
  });

  it('should return absolute https URIs unchanged regardless of the base host', () => {
    const uri = 'https://cloudfront.example.com/vod/0.ts';
    assert.equal(resolveSegmentUrl('https://example.com/base', uri), uri);
  });

  it('should join URIs that contain sub-path directories', () => {
    assert.equal(
      resolveSegmentUrl('https://cdn.example.com/base', 'sub/1080p60/0.ts'),
      'https://cdn.example.com/base/sub/1080p60/0.ts'
    );
  });
});

describe('localSegmentName', () => {
  it('should return relative URIs as-is', () => {
    assert.equal(localSegmentName('0.ts'), '0.ts');
    assert.equal(localSegmentName('sub/1080p60/0.ts'), 'sub/1080p60/0.ts');
  });

  it('should reduce absolute URIs to their basename', () => {
    assert.equal(localSegmentName('https://stream.kick.com/media/hls/1080p60/0.ts'), '0.ts');
    assert.equal(localSegmentName('https://cloudfront.example.com/vod/1080p60/segment-123.ts'), 'segment-123.ts');
  });

  it('should return a safe fallback when the URL cannot be parsed', () => {
    // A URI that matches the absolute pattern but is not a valid URL.
    assert.equal(localSegmentName('https://'), 'segment');
  });

  it('should produce distinct names for distinct absolute segments', () => {
    assert.notEqual(
      localSegmentName('https://stream.kick.com/media/hls/1080p60/0.ts'),
      localSegmentName('https://stream.kick.com/media/hls/1080p60/1.ts')
    );
  });

  it('should keep the extension so files are discoverable on resume', () => {
    assert.ok(localSegmentName('https://stream.kick.com/media/hls/1080p60/0.ts').endsWith('.ts'));
  });
});

describe('localizeM3u8', () => {
  it('should leave relative-URI playlists untouched', () => {
    const playlist = ['#EXTM3U', '#EXT-X-TARGETDURATION:10', '#EXTINF:10.0,', 'seg001.ts', '#EXT-X-ENDLIST'].join('\n');
    assert.equal(localizeM3u8(playlist), playlist);
  });

  it('should rewrite absolute segment URIs to basenames', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-TARGETDURATION:10',
      '#EXTINF:10.0,',
      'https://stream.kick.com/media/hls/1080p60/0.ts',
      '#EXTINF:10.0,',
      'https://stream.kick.com/media/hls/1080p60/1.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const localized = localizeM3u8(playlist);
    assert.ok(localized.includes('\n0.ts\n'));
    assert.ok(localized.includes('\n1.ts\n'));
    assert.ok(!localized.includes('https://'));
  });

  it('should rewrite EXT-X-MAP URIs while preserving other attributes', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-MAP:URI="https://cdn.kick.com/vod/init.mp4"',
      '#EXTINF:10.0,',
      'https://cdn.kick.com/vod/2214.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');

    const localized = localizeM3u8(playlist);
    assert.ok(localized.includes('#EXT-X-MAP:URI="init.mp4"'));
    assert.ok(!localized.includes('https://'));
  });

  it('should preserve -muted suffixes for mute reconciliation', () => {
    const playlist = ['#EXTM3U', '#EXTINF:10.0,', 'https://cdn.kick.com/vod/2215-muted.ts', '#EXT-X-ENDLIST'].join(
      '\n'
    );
    assert.ok(localizeM3u8(playlist).includes('\n2215-muted.ts\n'));
  });

  it('should leave comment tags other than EXT-X-MAP untouched', () => {
    const playlist = [
      '#EXTM3U',
      '#EXT-X-VERSION:3',
      '#EXT-X-TARGETDURATION:10',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXTINF:10.0,',
      'seg001.ts',
      '#EXT-X-ENDLIST',
    ].join('\n');
    assert.equal(localizeM3u8(playlist), playlist);
  });
});
