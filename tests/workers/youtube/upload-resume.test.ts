import { strict as assert } from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

// Every YouTube upload and ffmpeg cut the processor makes is recorded here.
const uploads: string[] = [];
const cuts: number[] = [];
let failUploadOfPart: number | null = null;

mock.module('../../../src/services/youtube/index.js', {
  namedExports: {
    uploadVideo: async (_t: string, _c: string, filePath: string) => {
      const part = Number(/part-(\d+)/.exec(filePath)?.[1] ?? 1);
      if (part === failUploadOfPart) throw new Error('simulated failure after earlier parts uploaded');
      uploads.push(filePath);
      return { videoId: `yt-${part}`, thumbnailUrl: `thumb-${part}` };
    },
    saveChaptersAndLinkParts: async () => {},
  },
});
mock.module('../../../src/db/queries/vods.js', {
  namedExports: {
    findVodById: async () => ({ id: 1, platform: 'twitch', title: 't', created_at: new Date() }),
  },
});
mock.module('../../../src/workers/utils/ffmpeg.js', {
  namedExports: { getMetadata: async () => ({ duration: 3 * 43_000 }) },
});
mock.module('../../../src/workers/utils/scratch-space.js', {
  namedExports: {
    cutWithScratchSpace: async (opts: { outputFile: string; start: number }) => {
      cuts.push(opts.start);
      return opts.outputFile;
    },
    createCutProgressTracker: () => () => ({ text: '', elapsedMs: 0 }),
  },
});

const { processVodUpload } = await import('../../../src/workers/youtube/vod-upload-processor.ts');
const { createPartProgress } = await import('../../../src/workers/youtube/part-progress.ts');

const log = { debug() {}, info() {}, warn() {}, error() {} } as never;

function fakeJob() {
  const job = {
    data: {} as Record<string, unknown>,
    updateData: async (d: Record<string, unknown>) => {
      job.data = d;
    },
  };
  return job;
}

function run(job: ReturnType<typeof fakeJob>) {
  return processVodUpload({
    tenantId: 't1',
    dbId: 1,
    vodId: 'v1',
    filePath: '/tmp/test-vods/t1/v1/v1.mp4',
    db: {} as never,
    config: { id: 't1', settings: { saveMP4: true }, youtube: { splitDuration: 43_000 } } as never,
    log,
    type: 'vod',
    partProgress: createPartProgress(job as never),
  });
}

describe('split VOD upload resumes without re-uploading parts', () => {
  beforeEach(() => {
    uploads.length = 0;
    cuts.length = 0;
    failUploadOfPart = null;
  });

  it('records each part in job data as soon as it is uploaded', async () => {
    const job = fakeJob();
    failUploadOfPart = 3;
    await assert.rejects(() => run(job), /simulated failure/);

    assert.deepEqual(Object.keys(job.data.uploadedParts as object), ['1', '2']);
    assert.equal(uploads.length, 2);
  });

  it('on retry skips the parts already on YouTube and returns all of them', async () => {
    const job = fakeJob();
    failUploadOfPart = 3;
    await assert.rejects(() => run(job));

    uploads.length = 0;
    cuts.length = 0;
    failUploadOfPart = null;
    const result = await run(job);

    assert.equal(uploads.length, 1, 'only part 3 is uploaded on the retry');
    assert.match(uploads[0] ?? '', /part-3/);
    assert.equal(cuts.length, 1, 'parts 1 and 2 are not cut again');
    assert.deepEqual(
      result.uploadedVideos.map((v) => [v.part, v.id, v.thumbnailUrl]),
      [
        [1, 'yt-1', 'thumb-1'],
        [2, 'yt-2', 'thumb-2'],
        [3, 'yt-3', 'thumb-3'],
      ]
    );
  });
});
