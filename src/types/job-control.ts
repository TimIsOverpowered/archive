import type { Jobs } from '../constants.ts';

/** Message the API publishes on Jobs.CANCEL_CHANNEL; worker processes act on it. */
export interface CancelJobEvent {
  queue: string;
  jobId: string;
  reason: typeof Jobs.CANCEL_REASON_STOP | typeof Jobs.CANCEL_REASON_ABORT;
  requestedBy?: string;
}

/** Redis key a worker sets when it found and signalled the job, so the API can report "acknowledged". */
export function cancelAckKey(queue: string, jobId: string): string {
  return `jobs:cancel:ack:${queue}:${jobId}`;
}
