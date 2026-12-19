import { strict as assert } from 'node:assert';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AppLogger } from '../../src/utils/logger.ts';
import { deleteTmpFileIfExists, getScratchDir, isInsideTmpPath } from '../../src/utils/path.ts';
import { finalizeFile } from '../../src/workers/utils/file-finalization.ts';

// tests/setup.ts sets TMP_PATH=/tmp/test-tmp and VOD_PATH=/tmp/test-vods
const TMP = '/tmp/test-tmp';
const VODS = '/tmp/test-vods';
const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as unknown as AppLogger;

const exists = (p: string) =>
  access(p)
    .then(() => true)
    .catch(() => false);

describe('isInsideTmpPath', () => {
  it('accepts paths under TMP_PATH only', () => {
    assert.equal(isInsideTmpPath(`${TMP}/t1/v1/v1.mp4`), true);
    assert.equal(isInsideTmpPath(`${VODS}/t1/v1/v1.mp4`), false);
    assert.equal(isInsideTmpPath(TMP), false);
    assert.equal(isInsideTmpPath(`${TMP}/../test-vods/x.mp4`), false);
    assert.equal(isInsideTmpPath(`${TMP}-other/x.mp4`), false);
  });
});

describe('getScratchDir', () => {
  it('writes next to a tmp source, but into the VOD tmp dir for a storage source', () => {
    assert.equal(getScratchDir({ tenantId: 't1', vodId: 'v1', sourcePath: `${TMP}/t1/v1/v1.mp4` }), `${TMP}/t1/v1`);
    assert.equal(getScratchDir({ tenantId: 't1', vodId: 'v1', sourcePath: `${VODS}/t1/v1/v1.mp4` }), `${TMP}/t1/v1`);
  });
});

describe('deleteTmpFileIfExists', () => {
  it('never deletes an archived file outside TMP_PATH', async (t) => {
    const archived = path.join(VODS, 'guard-test', 'v.mp4');
    const scratch = path.join(TMP, 'guard-test', 'v.mp4');
    t.after(async () => {
      await rm(path.join(VODS, 'guard-test'), { recursive: true, force: true });
      await rm(path.join(TMP, 'guard-test'), { recursive: true, force: true });
    });
    for (const f of [archived, scratch]) {
      await mkdir(path.dirname(f), { recursive: true });
      await writeFile(f, 'x');
    }

    await deleteTmpFileIfExists(archived);
    await deleteTmpFileIfExists(scratch);

    assert.equal(await exists(archived), true);
    assert.equal(await exists(scratch), false);
  });
});

describe('finalizeFile run twice', () => {
  it('treats an already-moved MP4 and missing tmp dir as done', async (t) => {
    const tmpDir = path.join(TMP, 'twice', 'v1');
    const src = path.join(tmpDir, 'v1.mp4');
    const dest = path.join(VODS, 'twice', 'v1', 'v1.mp4');
    const hlsDest = path.join(VODS, 'twice', 'v1', 'hls');
    t.after(async () => {
      await rm(path.join(TMP, 'twice'), { recursive: true, force: true });
      await rm(path.join(VODS, 'twice'), { recursive: true, force: true });
    });
    await mkdir(tmpDir, { recursive: true });
    await writeFile(src, 'video');
    await writeFile(path.join(tmpDir, '1.ts'), 'seg');

    const opts = {
      filePath: src,
      destPath: dest,
      tmpDir,
      saveMP4: true,
      saveHLS: true,
      hlsDestDir: hlsDest,
      excludedPath: src,
      log,
    };
    await finalizeFile(opts);
    assert.equal(await exists(dest), true);
    assert.equal(await exists(path.join(hlsDest, '1.ts')), true);
    assert.equal(await exists(tmpDir), false);

    await finalizeFile(opts);
    assert.equal(await exists(dest), true);
  });
});
