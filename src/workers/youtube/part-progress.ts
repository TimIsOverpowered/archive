import type { Job } from 'bullmq';

export interface UploadedPart {
  videoId: string;
  thumbnailUrl: string;
}

/**
 * Which parts of this job are already on YouTube.
 *
 * Every upload is recorded in the BullMQ job's data (Redis) the moment YouTube
 * accepts it, before any database write. If anything fails afterwards (DB error,
 * worker restart, disk full), the retry skips those parts instead of uploading
 * them again as duplicate videos.
 */
export interface PartProgress {
  get(part: number): UploadedPart | undefined;
  record(part: number, uploaded: UploadedPart): Promise<void>;
}

interface PartProgressJobData {
  uploadedParts?: Record<string, UploadedPart>;
}

export function createPartProgress(job: Job): PartProgress {
  const uploaded: Record<string, UploadedPart> = { ...((job.data as PartProgressJobData).uploadedParts ?? {}) };
  return {
    get: (part) => uploaded[String(part)],
    record: async (part, value) => {
      uploaded[String(part)] = value;
      await job.updateData({ ...(job.data as object), uploadedParts: { ...uploaded } });
    },
  };
}

/** Used where no job is available (e.g. direct calls): nothing is skipped or recorded. */
export const noPartProgress: PartProgress = {
  get: () => undefined,
  record: async () => {},
};
