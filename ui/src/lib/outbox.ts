/**
 * Messages this browser sent that Pi has not confirmed yet. Pure list operations: the
 * composer is freed at once and the text stays here until Pi takes it or the person
 * decides what to do with it. Nothing is ever resent automatically.
 */

export type DeliverAs = 'steer' | 'followUp';
export type PendingStatus = 'sending' | 'dispatched' | 'queued' | 'rejected' | 'cancelled' | 'unconfirmed';
export type DeliveryStatus = PendingStatus | 'observed';

export type PendingMessage = {
  id: string;
  sessionId: string;
  text: string;
  deliverAs: DeliverAs;
  status: PendingStatus;
  message?: string;
  at: number;
};

export type Delivery = { requestId: string; status: DeliveryStatus; message?: string };

export const MAX_PENDING = 30;
const DELIVERY_STATUSES: DeliveryStatus[] = ['sending', 'dispatched', 'queued', 'rejected', 'cancelled', 'unconfirmed', 'observed'];
export const NO_RECORD = 'The computer has no record of this message. Check Activity before sending it again.';
export const OUTBOX_FULL = 'Outbox is full (30 unresolved messages). Dismiss or edit one before sending more.';

export function isWaiting(status: PendingStatus) {
  return status === 'sending' || status === 'dispatched' || status === 'queued';
}

export function needsReconcile(status: PendingStatus) {
  return isWaiting(status) || status === 'unconfirmed';
}

function isSettled(status: DeliveryStatus) {
  return status === 'observed';
}

export function pruneSettled(list: PendingMessage[]) {
  if (!list.some(item => isSettled(item.status))) return list;
  return list.filter(item => !isSettled(item.status));
}

export function hasOutboxCapacity(list: PendingMessage[]) {
  return pruneSettled(list).length < MAX_PENDING;
}

export function statusLabel(item: Pick<PendingMessage, 'status' | 'deliverAs'>) {
  if (item.status === 'sending') return 'Sending…';
  if (item.status === 'dispatched') return 'Sending to Pi…';
  if (item.status === 'rejected') return 'Rejected';
  if (item.status === 'cancelled') return 'Cancelled';
  if (item.status === 'unconfirmed') return 'Not confirmed';
  if (item.deliverAs === 'steer') return 'Queued to steer';
  return 'Queued as follow-up';
}

export function addPending(list: PendingMessage[], item: PendingMessage) {
  const active = pruneSettled(list);
  if (active.length >= MAX_PENDING) return active;
  return [...active, item];
}

export function removePending(list: PendingMessage[], id: string) {
  return list.filter(item => item.id !== id);
}

/** A rejected or cancelled message is final; an unknown outcome can still be corrected. */
function canBecome(item: PendingMessage, status: DeliveryStatus) {
  if (status === 'observed') return item.status !== 'rejected' && item.status !== 'cancelled';
  if (isWaiting(item.status)) return true;
  return item.status === 'unconfirmed' && status !== 'sending' && status !== 'dispatched';
}

export function applyDelivery(list: PendingMessage[], delivery: Delivery) {
  const item = list.find(candidate => candidate.id === delivery.requestId);
  if (!item || !DELIVERY_STATUSES.includes(delivery.status) || !canBecome(item, delivery.status)) return list;
  if (delivery.status === 'observed') return removePending(list, item.id);
  const next: PendingMessage = { ...item, status: delivery.status, message: delivery.message?.slice(0, 500) };
  return list.map(candidate => {
    if (candidate.id === item.id) return next;
    return candidate;
  });
}

/** An `accepted` result means taken or queued. Queued messages wait for their own update. */
export function applyAccepted(list: PendingMessage[], id: string) {
  if (list.find(item => item.id === id)?.status === 'queued') return list;
  return applyDelivery(list, { requestId: id, status: 'observed' });
}

/** After a reconnect, the daemon's receipts decide what is still waiting or unconfirmed. */
export function reconcile(list: PendingMessage[], sessionId: string, receipts: Delivery[]) {
  let next = list;
  for (const item of list) {
    if (item.sessionId !== sessionId || !needsReconcile(item.status)) continue;
    const receipt = receipts.find(candidate => candidate.requestId === item.id);
    if (receipt) next = applyDelivery(next, receipt);
    else if (isWaiting(item.status)) next = applyDelivery(next, { requestId: item.id, status: 'unconfirmed', message: NO_RECORD });
  }
  return next;
}

export function restorePending(saved: string | null): PendingMessage[] {
  if (!saved) return [];
  try {
    const parsed: unknown = JSON.parse(saved);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is PendingMessage =>
      typeof item?.id === 'string' && typeof item.sessionId === 'string' && typeof item.text === 'string'
      && DELIVERY_STATUSES.includes(item.status) && !isSettled(item.status));
  } catch {
    // A damaged saved list is dropped; it only mirrors messages shown in this tab.
    return [];
  }
}

/** Put a returned message back without overwriting what was typed since. */
export function restoreToDraft(draft: string, text: string) {
  if (!draft.trim()) return text;
  return `${draft.replace(/\s+$/, '')}\n${text}`;
}
