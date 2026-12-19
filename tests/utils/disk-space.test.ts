import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { sleepWithSignal } from '../../src/utils/delay.ts';
import {
  DiskFullError,
  getDirSizeBytes,
  getTmpDiskUsage,
  isNoSpaceError,
  waitForDiskSpace,
} from '../../src/utils/disk-space.ts';
import type { AppLogger } from '../../src/utils/logger.ts';

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as unknown as AppLogger;

describe('isNoSpaceError', () => {
  it('matches ENOSPC and EDQUOT codes', () => {
    assert.equal(isNoSpaceError(Object.assign(new Error('x'), { code: 'ENOSPC' })), true);
    assert.equal(isNoSpaceError(Object.assign(new Error('x'), { code: 'EDQUOT' })), true);
  });

  it('matches ffmpeg stderr text and nested causes', () => {
    assert.equal(isNoSpaceError(new Error('FFmpeg exited with code 1: No space left on device')), true);
    assert.equal(isNoSpaceError(new Error('wrapper', { cause: { code: 'ENOSPC' } })), true);
    assert.equal(isNoSpaceError(new AggregateError([new Error('a'), { code: 'ENOSPC' }])), true);
    assert.equal(isNoSpaceError(new DiskFullError('waiting')), true);
  });

  it('ignores unrelated errors', () => {
    assert.equal(isNoSpaceError(new Error('status 404')), false);
    assert.equal(isNoSpaceError(Object.assign(new Error('x'), { code: 'ECONNRESET' })), false);
    assert.equal(isNoSpaceError(null), false);
  });
});

describe('getTmpDiskUsage', () => {
  it('reports total/free space and a pressure level for TMP_PATH', async () => {
    const usage = await getTmpDiskUsage(true);
    assert.ok(usage.totalBytes > 0);
    assert.ok(usage.freeBytes >= 0 && usage.freeBytes <= usage.totalBytes);
    assert.ok(['ok', 'low', 'critical'].includes(usage.pressure));
  });
});

describe('waitForDiskSpace', () => {
  it('returns immediately when enough space is free', async () => {
    await waitForDiskSpace({ requiredBytes: 0, log });
  });

  it('throws DiskFullError when hard-aborted while space is insufficient', async () => {
    const controller = new AbortController();
    controller.abort('abort');
    await assert.rejects(
      () => waitForDiskSpace({ requiredBytes: Number.MAX_SAFE_INTEGER, log, signal: controller.signal }),
      DiskFullError
    );
  });
});

describe('getDirSizeBytes', () => {
  it('sums file sizes recursively and honours the exclude path', async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'disk-space-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, 'sub'));
    await writeFile(path.join(dir, 'a.ts'), 'x'.repeat(100));
    await writeFile(path.join(dir, 'sub', 'b.ts'), 'x'.repeat(50));
    await writeFile(path.join(dir, 'out.mp4'), 'x'.repeat(1000));

    assert.equal(await getDirSizeBytes(dir), 1150);
    assert.equal(await getDirSizeBytes(dir, path.join(dir, 'out.mp4')), 150);
    assert.equal(await getDirSizeBytes(path.join(dir, 'missing')), 0);
  });
});

describe('sleepWithSignal', () => {
  it('resolves early when the signal aborts', async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 10);
    await sleepWithSignal(10_000, controller.signal);
    assert.ok(Date.now() - started < 1000);
  });
});
