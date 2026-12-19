import { strict as assert } from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

process.env.VOD_PATH = '/tmp/test-vods';
process.env.TMP_PATH = '/tmp/test-tmp';

interface FlowNode {
  name: string;
  queueName: string;
  data: Record<string, unknown>;
  opts: Record<string, unknown>;
  children?: FlowNode[];
}

const added: FlowNode[] = [];

mock.module('../../../src/workers/queues/queue.js', {
  namedExports: {
    defaultJobOptions: { attempts: 5 },
    getFlowProducer: () => ({
      add: async (node: FlowNode) => {
        added.push(node);
        return { job: { id: node.opts.jobId } };
      },
    }),
    getYoutubeUploadQueue: () => ({ name: 'youtube_upload' }),
    getVodFinalizeFileQueue: () => ({ name: 'vod_finalize_file' }),
    getFileCopyQueue: () => ({ name: 'file_copy' }),
    getStandardVodQueueName: (tenantId: string) => `vod_standard_${tenantId}`,
  },
});

const { queueYoutubeUploads } = await import('../../../src/workers/jobs/youtube.job.ts');

function makeCtx(settings: Record<string, unknown>) {
  return {
    tenantId: 't1',
    db: {} as never,
    config: {
      id: 't1',
      settings: { saveMP4: true, saveHLS: false, ...settings },
      youtube: { upload: true, vodUpload: true, perGameUpload: false },
    } as never,
  };
}

const base = {
  dbId: 1,
  vodId: 'v1',
  platform: 'twitch' as const,
  type: 'vod' as const,
};

describe('queueYoutubeUploads finalize-first ordering', () => {
  beforeEach(() => {
    added.length = 0;
  });

  it('finalizes a fresh tmp file before uploading, and uploads from storage', async () => {
    await queueYoutubeUploads({
      ...base,
      ctx: makeCtx({}),
      filePath: '/tmp/test-tmp/t1/v1/v1.mp4',
      workDir: '/tmp/test-tmp/t1/v1',
    });

    assert.equal(added.length, 1);
    const top = added[0] as FlowNode;
    assert.equal(top.queueName, 'youtube_upload');
    assert.equal(top.data.filePath, '/tmp/test-vods/t1/v1/v1.mp4');
    assert.equal(top.data.workDir, undefined, 'upload must not own (or reap) the tmp dir');

    const finalize = top.children?.[0] as FlowNode;
    assert.equal(finalize.queueName, 'vod_finalize_file');
    assert.equal(finalize.data.filePath, '/tmp/test-tmp/t1/v1/v1.mp4');
    assert.equal(finalize.data.workDir, '/tmp/test-tmp/t1/v1');
    assert.equal(finalize.children, undefined);
  });

  it('puts a pending download underneath finalize', async () => {
    await queueYoutubeUploads({
      ...base,
      ctx: makeCtx({}),
      filePath: '/tmp/test-tmp/t1/v1/v1.mp4',
      workDir: '/tmp/test-tmp/t1/v1',
      downloadJobId: 'vod_v1',
    });

    const finalize = added[0]?.children?.[0] as FlowNode;
    assert.equal(finalize.queueName, 'vod_finalize_file');
    assert.equal(finalize.children?.[0]?.queueName, 'vod_standard_t1');
    assert.equal(finalize.children?.[0]?.opts.jobId, 'vod_v1');
  });

  it('keeps the original order when the tenant does not save MP4s', async () => {
    await queueYoutubeUploads({
      ...base,
      ctx: makeCtx({ saveMP4: false }),
      filePath: '/tmp/test-tmp/t1/v1/v1.mp4',
      workDir: '/tmp/test-tmp/t1/v1',
    });

    const top = added[0] as FlowNode;
    assert.equal(top.queueName, 'vod_finalize_file');
    assert.equal(top.children?.[0]?.queueName, 'youtube_upload');
    assert.equal(top.children?.[0]?.data.filePath, '/tmp/test-tmp/t1/v1/v1.mp4');
  });

  it('keeps the original order for files already in storage', async () => {
    await queueYoutubeUploads({
      ...base,
      ctx: makeCtx({}),
      filePath: '/tmp/test-vods/t1/v1/v1.mp4',
      copiedFromStorage: true,
    });

    const top = added[0] as FlowNode;
    assert.equal(top.queueName, 'vod_finalize_file');
    assert.equal(top.data.copiedFromStorage, true);
  });

  it('keeps the original order for DMCA-processed files', async () => {
    await queueYoutubeUploads({
      ...base,
      ctx: makeCtx({}),
      filePath: '/tmp/test-tmp/t1/v1/v1.mp4',
      dmcaProcessed: true,
    });

    assert.equal((added[0] as FlowNode).queueName, 'vod_finalize_file');
  });

  it('queues nothing when uploads are disabled and there is no download to finalize', async () => {
    const ctx = makeCtx({});
    (ctx.config as { youtube: { upload: boolean } }).youtube.upload = false;
    await queueYoutubeUploads({ ...base, ctx, filePath: '/tmp/test-tmp/t1/v1/v1.mp4' });
    assert.equal(added.length, 0);
  });
});
