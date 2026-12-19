import { strict as assert } from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AppLogger } from '../../../src/utils/logger.ts';
import { wrapWorkerProcessor, type WorkerOutcome } from '../../../src/workers/utils/worker-wrapper.ts';
import { reapWorkDir } from '../../../src/workers/utils/workdir.ts';

function makeLog(): AppLogger {
  const noop = () => {};
  return { info: noop, warn: noop, error: noop, debug: noop, child: () => makeLog() } as unknown as AppLogger;
}

function makeJob(attempts: number, attemptsMade: number): any {
  return { id: 'job-1', opts: { attempts }, attemptsMade };
}

describe('wrapWorkerProcessor outcome', () => {
  async function runFailing(attempts: number, attemptsMade: number): Promise<WorkerOutcome | undefined> {
    let captured: WorkerOutcome | undefined;
    const processor = wrapWorkerProcessor(
      async () => ({ log: makeLog() }),
      async () => {
        throw new Error('boom');
      },
      {
        errorMeta: () => ({}),
        errorAlert: async () => {},
        finally: async (_ctx, _job, outcome) => {
          captured = outcome;
        },
      }
    );
    await processor(makeJob(attempts, attemptsMade)).catch(() => {});
    return captured;
  }

  it('reports willRetry=true while attempts remain', async () => {
    const outcome = await runFailing(3, 0);
    assert.ok(outcome);
    assert.equal(outcome.failed, true);
    assert.equal(outcome.willRetry, true);
  });

  it('reports willRetry=true on the penultimate attempt', async () => {
    const outcome = await runFailing(3, 1);
    assert.ok(outcome);
    assert.equal(outcome.willRetry, true);
  });

  it('reports willRetry=false on the final attempt', async () => {
    const outcome = await runFailing(3, 2);
    assert.ok(outcome);
    assert.equal(outcome.failed, true);
    assert.equal(outcome.willRetry, false);
  });

  it('reports failed=false on success', async () => {
    let captured: WorkerOutcome | undefined;
    const processor = wrapWorkerProcessor(
      async () => ({ log: makeLog() }),
      async () => ({ ok: true }),
      {
        errorMeta: () => ({}),
        errorAlert: async () => {},
        finally: async (_ctx, _job, outcome) => {
          captured = outcome;
        },
      }
    );
    await processor(makeJob(3, 0));
    assert.ok(captured);
    assert.equal(captured.failed, false);
    assert.equal(captured.willRetry, false);
  });

  it('reports willRetry=false for UnrecoverableError', async () => {
    let captured: WorkerOutcome | undefined;
    const processor = wrapWorkerProcessor(
      async () => ({ log: makeLog() }),
      async () => {
        const err = new Error('unrecoverable');
        err.name = 'UnrecoverableError';
        throw err;
      },
      {
        errorMeta: () => ({}),
        errorAlert: async () => {},
        finally: async (_ctx, _job, outcome) => {
          captured = outcome;
        },
      }
    );
    await processor(makeJob(3, 0)).catch(() => {});
    assert.ok(captured);
    assert.equal(captured.failed, true);
    assert.equal(captured.willRetry, false);
  });
});

describe('reapWorkDir', () => {
  it('removes an existing directory recursively', async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'reap-'));
    const target = path.join(base, 'tenant', 'vod-123');
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'file.mp4'), 'data');

    await reapWorkDir(target, makeLog());

    await assert.rejects(fs.access(target), 'target dir should have been removed');
    await fs.rm(base, { recursive: true, force: true });
  });

  it('is a no-op when workDir is undefined', async () => {
    await assert.doesNotReject(reapWorkDir(undefined, makeLog()));
  });

  it('is a no-op when the directory does not exist', async () => {
    await assert.doesNotReject(reapWorkDir(path.join(os.tmpdir(), 'does-not-exist-xyz'), makeLog()));
  });
});

describe('wrapWorkerProcessor disk-full handling', () => {
  function makeDelayableJob() {
    const moveToDelayedCalls: Array<{ ts: number; token: string }> = [];
    const job = {
      id: 'job-disk',
      queueName: 'vod_live',
      opts: { attempts: 3 },
      attemptsMade: 2,
      data: {} as Record<string, unknown>,
      moveToDelayed: async (ts: number, token: string) => {
        moveToDelayedCalls.push({ ts, token });
      },
      updateData: async (data: Record<string, unknown>) => {
        job.data = data;
      },
    };
    return { job, moveToDelayedCalls };
  }

  function makeProcessor(error: unknown, onOutcome: (o: WorkerOutcome) => void) {
    return wrapWorkerProcessor(
      async () => ({ log: makeLog() }),
      async () => {
        throw error;
      },
      {
        errorMeta: () => ({}),
        errorAlert: async () => {
          throw new Error('errorAlert must not run for disk-full delays');
        },
        finally: async (_ctx, _job, outcome) => onOutcome(outcome),
      }
    );
  }

  it('moves an ENOSPC failure back to delayed without using an attempt and flags diskFull', async () => {
    const { job, moveToDelayedCalls } = makeDelayableJob();
    let outcome: WorkerOutcome | undefined;
    const enospc = Object.assign(new Error('write failed'), { code: 'ENOSPC' });
    const processor = makeProcessor(enospc, (o) => {
      outcome = o;
    });

    await assert.rejects(
      () => processor(job as any, 'token-1'),
      (err: Error) => err.name === 'DelayedError'
    );
    assert.equal(moveToDelayedCalls.length, 1);
    assert.equal(moveToDelayedCalls[0]?.token, 'token-1');
    assert.ok(outcome);
    assert.equal(outcome.diskFull, true);
  });

  it('backs off longer on each disk-full delay and records the count in job data', async () => {
    const { job, moveToDelayedCalls } = makeDelayableJob();
    const enospc = Object.assign(new Error('write failed'), { code: 'ENOSPC' });
    const processor = makeProcessor(enospc, () => {});

    for (let i = 0; i < 3; i++) {
      await assert.rejects(() => processor(job as any, 'token-1'));
    }
    assert.equal(job.data.diskFullDelays, 3);
    const now = Date.now();
    const delays = moveToDelayedCalls.map((c) => c.ts - now);
    assert.ok((delays[1] ?? 0) > (delays[0] ?? 0) && (delays[2] ?? 0) > (delays[1] ?? 0));
  });

  it('detects "No space left on device" in an ffmpeg error message', async () => {
    const { job, moveToDelayedCalls } = makeDelayableJob();
    const processor = makeProcessor(new Error('FFmpeg exited with code 1: No space left on device'), () => {});
    await assert.rejects(() => processor(job as any, 'token-1'));
    assert.equal(moveToDelayedCalls.length, 1);
  });

  it('treats a hard-aborted disk-full job as a normal failure', async () => {
    const { job, moveToDelayedCalls } = makeDelayableJob();
    let outcome: WorkerOutcome | undefined;
    const controller = new AbortController();
    controller.abort('abort');
    const enospc = Object.assign(new Error('write failed'), { code: 'ENOSPC' });
    const processor = wrapWorkerProcessor(
      async () => ({ log: makeLog() }),
      async () => {
        throw enospc;
      },
      {
        errorMeta: () => ({}),
        errorAlert: async () => {},
        finally: async (_ctx, _job, o) => {
          outcome = o;
        },
      }
    );
    await assert.rejects(() => processor(job as any, 'token-1', controller.signal), /write failed/);
    assert.equal(moveToDelayedCalls.length, 0);
    assert.equal(outcome?.diskFull, false);
  });
});
