import type { SupabaseClient } from '@supabase/supabase-js';

import { allowedPredecessors, isRecipientStatus } from '@/lib/broadcast-status';

export const BROADCAST_REPLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const PENDING_BROADCAST_STATUS_TTL_MS = 24 * 60 * 60 * 1000;

export type ContactDeliverabilityStatus =
  | 'valid'
  | 'undeliverable'
  | 'ecosystem_throttled';

export interface RecipientStatusFailure {
  code: number;
  title: string;
  message?: string | null;
  details: string | null;
}

export interface RecipientStatusEvent {
  accountId?: string | null;
  whatsappMessageId: string;
  status: string;
  occurredAt: string;
  failure: RecipientStatusFailure | null;
}

export type RecipientStatusOutcome = 'updated' | 'skipped' | 'error';

function failureMessage(failure: RecipientStatusFailure): string {
  const extra =
    failure.details ||
    (failure.message && failure.message !== failure.title
      ? failure.message
      : null);
  return `[${failure.code}] ${failure.title}` + (extra ? `: ${extra}` : '');
}

export function deliverabilityForErrorCode(
  code: number | null | undefined
): ContactDeliverabilityStatus | null {
  if (code === 131026) return 'undeliverable';
  if (code === 131049) return 'ecosystem_throttled';
  return null;
}

async function updateContactsDeliverability(
  db: SupabaseClient,
  contactIds: string[],
  code: number
): Promise<void> {
  const deliverability = deliverabilityForErrorCode(code);
  if (!deliverability || contactIds.length === 0) return;

  const { error } = await db
    .from('contacts')
    .update({
      deliverability_status: deliverability,
      deliverability_error_code: code,
      deliverability_updated_at: new Date().toISOString(),
    })
    .in('id', contactIds);

  if (error) {
    console.error(
      '[broadcast-webhook] updating contact deliverability failed:',
      error.message
    );
  }
}

async function parkPendingBroadcastStatus(
  db: SupabaseClient,
  event: RecipientStatusEvent
): Promise<void> {
  const { error } = await db.from('pending_broadcast_statuses').upsert(
    {
      account_id: event.accountId ?? null,
      wamid: event.whatsappMessageId,
      status: event.status,
      error_code: event.failure?.code ?? null,
      error_title: event.failure?.title ?? null,
      error_details:
        event.failure?.details ?? event.failure?.message ?? null,
      error_message: event.failure ? failureMessage(event.failure) : null,
      occurred_at: event.occurredAt,
    },
    { onConflict: 'wamid,status', ignoreDuplicates: true }
  );

  if (error) {
    console.error(
      '[broadcast-webhook] parking early broadcast status failed:',
      error.message
    );
    return;
  }

  const { error: pruneError } = await db
    .from('pending_broadcast_statuses')
    .delete()
    .lt(
      'created_at',
      new Date(Date.now() - PENDING_BROADCAST_STATUS_TTL_MS).toISOString()
    );
  if (pruneError) {
    console.error(
      '[broadcast-webhook] pruning stale early broadcast statuses failed:',
      pruneError.message
    );
  }
}

export async function applyBroadcastRecipientStatus(
  db: SupabaseClient,
  event: RecipientStatusEvent
): Promise<RecipientStatusOutcome> {
  if (!isRecipientStatus(event.status)) return 'skipped';
  const predecessors = allowedPredecessors(event.status);
  if (predecessors.length === 0) return 'skipped';

  const update: Record<string, unknown> = { status: event.status };
  if (event.status === 'sent') update.sent_at = event.occurredAt;
  if (event.status === 'delivered') update.delivered_at = event.occurredAt;
  if (event.status === 'read') update.read_at = event.occurredAt;
  if (event.failure) {
    update.error_code = event.failure.code;
    update.error_title = event.failure.title;
    update.error_details =
      event.failure.details ?? event.failure.message ?? null;
    update.error_message = failureMessage(event.failure);
  }

  const { data, error } = await db
    .from('broadcast_recipients')
    .update(update)
    .eq('whatsapp_message_id', event.whatsappMessageId)
    .in('status', predecessors)
    .select('id, contact_id');

  if (error) {
    console.error('Error updating broadcast recipient status:', error);
    return 'error';
  }

  if (data && data.length > 0) {
    if (event.status === 'failed' && event.failure) {
      const contactIds = Array.from(
        new Set(
          data
            .map((r: { contact_id?: string | null }) => r.contact_id)
            .filter(
              (id): id is string => typeof id === 'string' && id.length > 0
            )
        )
      );
      await updateContactsDeliverability(db, contactIds, event.failure.code);
    }
    return 'updated';
  }

  // No row transitioned — check if a recipient with this wamid already exists
  // (idempotent replay / out-of-order late status) vs hasn't been stamped yet.
  const { data: existingRows, error: lookupError } = await db
    .from('broadcast_recipients')
    .select('id')
    .eq('whatsapp_message_id', event.whatsappMessageId)
    .limit(1);

  if (!lookupError && (!existingRows || existingRows.length === 0)) {
    await parkPendingBroadcastStatus(db, event);
  }

  return 'skipped';
}

interface LatestBroadcastRecipient {
  id: string;
  status: string;
  sent_at: string | null;
}

export function isReplyAttributable(
  recipient: LatestBroadcastRecipient,
  now: Date
): boolean {
  if (!isRecipientStatus(recipient.status)) return false;
  if (!allowedPredecessors('replied').includes(recipient.status)) return false;
  if (!recipient.sent_at) return false;
  const sentAt = Date.parse(recipient.sent_at);
  if (Number.isNaN(sentAt)) return false;
  return now.getTime() - sentAt <= BROADCAST_REPLY_WINDOW_MS;
}

export async function flagBroadcastReply(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
  now: Date = new Date()
): Promise<RecipientStatusOutcome> {
  const { data: rows, error } = await db
    .from('broadcast_recipients')
    .select('id, status, sent_at, broadcasts!inner(account_id)')
    .eq('contact_id', contactId)
    .eq('broadcasts.account_id', accountId)
    .order('created_at', { ascending: false })
    .limit(1);

  if (error) {
    console.error('Error fetching latest broadcast recipient:', error);
    return 'error';
  }
  const latest = (rows?.[0] ?? null) as LatestBroadcastRecipient | null;
  if (!latest || !isReplyAttributable(latest, now)) return 'skipped';

  const { data: updated, error: updateError } = await db
    .from('broadcast_recipients')
    .update({ status: 'replied', replied_at: now.toISOString() })
    .eq('id', latest.id)
    .in('status', allowedPredecessors('replied'))
    .select('id');

  if (updateError) {
    console.error('Error marking broadcast recipient replied:', updateError);
    return 'error';
  }
  return updated && updated.length > 0 ? 'updated' : 'skipped';
}
