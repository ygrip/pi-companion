/** What the companion is told about Pi compacting a session, however it was started. */
import { looksLikeSecret } from './sensitive.ts';

export type CompactionReason = 'manual' | 'threshold' | 'overflow';
export type CompactionDetails = { reason?: CompactionReason; willRetry?: boolean };
export type CompactionOutcome = CompactionDetails & {
  state: 'completed' | 'failed' | 'aborted';
  message?: string;
  summary?: string;
  tokensBefore?: number;
};
export type CompactionUpdate = CompactionDetails & Partial<Omit<CompactionOutcome, 'state'>> & {
  state: 'running' | CompactionOutcome['state'];
};

const MAX_SUMMARY = 4000;
const MAX_MESSAGE = 300;

function boundedSummary(summary: unknown) {
  if (typeof summary !== 'string' || !summary.trim() || looksLikeSecret(summary)) return undefined;
  if (summary.length <= MAX_SUMMARY) return summary;
  return summary.slice(0, MAX_SUMMARY) + '…';
}

/** Translate Pi's success and failure events; older releases omit some of these fields. */
export function completedCompaction(event: any): CompactionOutcome {
  return {
    state: 'completed', reason: event?.reason, willRetry: event?.willRetry === true,
    summary: boundedSummary(event?.compactionEntry?.summary), tokensBefore: event?.compactionEntry?.tokensBefore
  };
}

export function failedCompaction(event: any): CompactionOutcome {
  let state: CompactionOutcome['state'] = 'failed';
  if (event?.aborted) state = 'aborted';
  let message: string | undefined;
  if (typeof event?.errorMessage === 'string' && !looksLikeSecret(event.errorMessage)) message = event.errorMessage.slice(0, MAX_MESSAGE);
  return { state, reason: event?.reason, willRetry: event?.willRetry === true, message };
}
