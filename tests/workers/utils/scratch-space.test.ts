import { strict as assert } from 'node:assert';
import { mkdtemp, open, rm, statfs, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

// Thresholds are read once from env; set them before importing source modules.
process.env.TMP_LOW_FREE_GB = '0';
process.env.TMP_CRITICAL_FREE_GB = '0';

const { DiskFullError } = await import('../../../src/utils/disk-space.ts');
const { assertScratchSpace } = await import('../../../src/workers/utils/scratch-space.ts');
const { cutVideoSegment } = await import('../../../src/workers/utils/ffmpeg.ts');

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never;

async function sparseFile(dir: string, name: string, size: number): Promise<string> {
  const p = path.join(dir, name);
  const fh = await open(p, 'w');
  await fh.truncate(size);
  await fh.close();
  return p;
}

describe('assertScratchSpace', () => {
  it('passes when the estimated cut fits and scales the estimate by duration', async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'scratch-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const src = path.join(dir, 'src.mp4');
    await writeFile(src, Buffer.alloc(10_000));

    const estimate = await assertScratchSpace({
      sourcePath: src,
      sourceDuration: 100,
      cutDuration: 10,
      label: 'x',
      log,
    });
    assert.equal(estimate, Math.ceil(10_000 * 0.1 * 1.02));
  });

  it('delays (DiskFullError) when the cut is bigger than current free space', async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'scratch-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const fs = await statfs(process.env.TMP_PATH as string);
    const free = fs.bavail * fs.bsize;
    const total = fs.blocks * fs.bsize;
    // Between free and total: could fit on this disk, but not right now.
    const src = await sparseFile(dir, 'big.mp4', Math.floor((free + (total - free) * 0.5) / 1.02));

    await assert.rejects(
      () => assertScratchSpace({ sourcePath: src, sourceDuration: 1, cutDuration: 1, label: 'big cut', log }),
      DiskFullError
    );
  });

  it('fails permanently when the cut could never fit on the disk', async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'scratch-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const fs = await statfs(process.env.TMP_PATH as string);
    const src = await sparseFile(dir, 'huge.mp4', fs.blocks * fs.bsize * 2);

    await assert.rejects(
      () => assertScratchSpace({ sourcePath: src, sourceDuration: 1, cutDuration: 1, label: 'huge cut', log }),
      (err: Error) => err.name === 'UnrecoverableError' && /could|at most/.test(err.message)
    );
  });
});

describe('cutVideoSegment', () => {
  it('deletes partial output when ffmpeg fails', async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cut-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const out = path.join(dir, 'out.mp4');
    await writeFile(out, 'partial data from a failed run');

    await assert.rejects(() =>
      cutVideoSegment({ source: path.join(dir, 'missing.mp4'), start: 0, duration: 10, outputFile: out })
    );
    await assert.rejects(() => open(out), { code: 'ENOENT' });
  });
});

describe('createCutProgressTracker', () => {
  it('shows percent, elapsed time and an estimate of time left', async () => {
    const { createCutProgressTracker } = await import('../../../src/workers/utils/scratch-space.ts');
    const track = createCutProgressTracker();
    assert.match(track(0).text, /^0% · \d+s elapsed$/);
    assert.match(track(50).text, /^50% · \d+s elapsed · ~\d+s left$/);
    assert.doesNotMatch(track(100).text, /left/);
  });
});
