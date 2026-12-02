import type { SupabaseClient } from '@supabase/supabase-js';
import { isUuid } from '@/lib/api/v1/pagination';
import { pageAfterRangeError, pageAfterShrink } from '@/lib/contacts/page-bounds';
import {
  contactSearchFilter,
  contactSearchPattern,
  sanitizeContactSearch,
} from '@/lib/contacts/search-filter';
import type {
  BulkContactFilterScope,
  Contact,
  ContactLastBroadcastSummary,
  ContactLastMessageSummary,
  ContactWithDeliveryMeta,
  LastMessageStatusFilter,
  LastMessageStatusValue,
  RecipientStatus,
  Tag,
} from '@/types';

export const ALLOWED_PAGE_SIZES = new Set([25, 50, 100]);
export const DEFAULT_PAGE_SIZE = 25;

const DELIVERY_META_CHUNK_SIZE = 50;
const RPC_PAGE_SIZE = 1000;

export const VALID_LAST_MESSAGE_STATUS_FILTERS = new Set<LastMessageStatusFilter>([
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
  'failed',
  'none',
]);

export interface ContactDeliveryMeta {
  lastBroadcast: ContactLastBroadcastSummary | null;
  lastMessage: ContactLastMessageSummary | null;
}

export interface QueryContactsListInput {
  accountId: string;
  page?: number;
  pageSize?: number;
  filters?: BulkContactFilterScope;
}

export interface QueryContactsListResult {
  contacts: ContactWithDeliveryMeta[];
  totalCount: number;
  page: number;
  pageSize: number;
}

export function normalizePageSize(raw?: number): number {
  if (typeof raw === 'number' && ALLOWED_PAGE_SIZES.has(raw)) {
    return raw;
  }
  return DEFAULT_PAGE_SIZE;
}

function chunkList<T>(items: T[], size: number): T[][] {
  if (items.length === 0) return [];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

function parseTimestamp(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function formatMessageError(row: {
  error_code?: number | null;
  error_title?: string | null;
  error_details?: string | null;
}): string | null {
  const parts: string[] = [];
  if (row.error_code != null) parts.push(`[${row.error_code}]`);
  if (row.error_title) parts.push(row.error_title);
  if (row.error_details && row.error_details !== row.error_title) {
    parts.push(row.error_details);
  }
  return parts.length > 0 ? parts.join(' ') : null;
}

function pickJoinedBroadcast(
  raw: unknown
): { id: string; name: string; template_name: string | null } | null {
  const item = Array.isArray(raw) ? raw[0] : raw;
  if (!item || typeof item !== 'object') return null;
  const obj = item as Record<string, unknown>;
  if (typeof obj.id !== 'string' || typeof obj.name !== 'string') return null;
  return {
    id: obj.id,
    name: obj.name,
    template_name:
      typeof obj.template_name === 'string' ? obj.template_name : null,
  };
}

/**
 * Pure predicate checking whether hydrated delivery metadata satisfies a
 * last-message-status filter.
 */
export function matchesLastMessageStatus(
  meta: ContactDeliveryMeta | undefined,
  filter: LastMessageStatusFilter
): boolean {
  const status = meta?.lastMessage?.status;
  if (filter === 'none') {
    return !status;
  }
  if (filter === 'pending') {
    return status === 'pending' || status === 'sending';
  }
  return status === filter;
}

/**
 * Hydrates `lastBroadcast` (latest broadcast recipient row) and `lastMessage`
 * (most recent outbound message across broadcasts and 1:1/automation messages)
 * for the given `contactIds` within `accountId`.
 */
export async function hydrateContactsDeliveryMeta(
  supabase: SupabaseClient,
  accountId: string,
  contactIds: string[]
): Promise<Map<string, ContactDeliveryMeta>> {
  const result = new Map<string, ContactDeliveryMeta>();
  if (contactIds.length === 0) return result;

  for (const id of contactIds) {
    result.set(id, { lastBroadcast: null, lastMessage: null });
  }

  for (const chunk of chunkList(contactIds, DELIVERY_META_CHUNK_SIZE)) {
    const bestBroadcastByContact = new Map<
      string,
      ContactLastBroadcastSummary & { sortTs: number }
    >();

    const convsPromise = supabase
      .from('conversations')
      .select('id, contact_id')
      .eq('account_id', accountId)
      .in('contact_id', chunk);

    // Fetch broadcast_recipients newest-first; paginate only if PostgREST hits 1000 rows
    let recipientOffset = 0;
    while (true) {
      const { data: recRows, error: recErr } = await supabase
        .from('broadcast_recipients')
        .select(
          'contact_id, broadcast_id, status, sent_at, created_at, error_code, error_message, broadcasts(id, name, template_name)'
        )
        .in('contact_id', chunk)
        .order('created_at', { ascending: false })
        .range(recipientOffset, recipientOffset + RPC_PAGE_SIZE - 1);

      if (recErr) throw recErr;
      const rows = (recRows ?? []) as Record<string, unknown>[];

      for (const raw of rows) {
        const contactId = raw.contact_id;
        if (typeof contactId !== 'string') continue;

        const joinedBroadcast = pickJoinedBroadcast(raw.broadcasts);
        if (!joinedBroadcast) continue;

        const sentAt = typeof raw.sent_at === 'string' ? raw.sent_at : null;
        const createdAt =
          typeof raw.created_at === 'string' ? raw.created_at : '';
        const effectiveIso = sentAt ?? createdAt;
        const sortTs = parseTimestamp(effectiveIso);

        const currentBest = bestBroadcastByContact.get(contactId);
        if (!currentBest || sortTs > currentBest.sortTs) {
          bestBroadcastByContact.set(contactId, {
            broadcastId: joinedBroadcast.id,
            broadcastName: joinedBroadcast.name,
            templateName: joinedBroadcast.template_name,
            status: raw.status as RecipientStatus,
            sentAt,
            createdAt,
            errorCode:
              typeof raw.error_code === 'number' ? raw.error_code : null,
            errorMessage:
              typeof raw.error_message === 'string' ? raw.error_message : null,
            sortTs,
          });
        }
      }

      if (rows.length < RPC_PAGE_SIZE) break;
      recipientOffset += RPC_PAGE_SIZE;
    }

    const convsRes = await convsPromise;
    if (convsRes.error) throw convsRes.error;

    const contactByConv = new Map<string, string>();
    const convIds: string[] = [];
    for (const conv of (convsRes.data ?? []) as {
      id: string;
      contact_id: string;
    }[]) {
      contactByConv.set(conv.id, conv.contact_id);
      convIds.push(conv.id);
    }

    const uniqueConvContacts = new Set(contactByConv.values());
    const bestDirectByContact = new Map<
      string,
      ContactLastMessageSummary & { sortTs: number }
    >();

    if (convIds.length > 0) {
      let msgOffset = 0;
      while (true) {
        const { data: msgRows, error: msgErr } = await supabase
          .from('messages')
          .select(
            'conversation_id, status, created_at, error_code, error_title, error_details'
          )
          .in('conversation_id', convIds)
          .in('sender_type', ['agent', 'bot'])
          .order('created_at', { ascending: false })
          .range(msgOffset, msgOffset + RPC_PAGE_SIZE - 1);

        if (msgErr) throw msgErr;
        const rows = (msgRows ?? []) as {
          conversation_id: string;
          status: LastMessageStatusValue;
          created_at: string;
          error_code?: number | null;
          error_title?: string | null;
          error_details?: string | null;
        }[];

        for (const row of rows) {
          const contactId = contactByConv.get(row.conversation_id);
          if (!contactId) continue;

          const sortTs = parseTimestamp(row.created_at);
          const currentBest = bestDirectByContact.get(contactId);
          if (!currentBest || sortTs > currentBest.sortTs) {
            bestDirectByContact.set(contactId, {
              source: 'message',
              status: row.status,
              sentAt: row.created_at,
              errorCode: row.error_code ?? null,
              errorMessage: formatMessageError(row),
              sortTs,
            });
          }
        }

        if (
          rows.length < RPC_PAGE_SIZE ||
          bestDirectByContact.size >= uniqueConvContacts.size
        ) {
          break;
        }
        msgOffset += RPC_PAGE_SIZE;
      }
    }

    for (const id of chunk) {
      const broadcastEntry = bestBroadcastByContact.get(id);
      const directEntry = bestDirectByContact.get(id);

      const lastBroadcast: ContactLastBroadcastSummary | null = broadcastEntry
        ? {
            broadcastId: broadcastEntry.broadcastId,
            broadcastName: broadcastEntry.broadcastName,
            templateName: broadcastEntry.templateName,
            status: broadcastEntry.status,
            sentAt: broadcastEntry.sentAt,
            createdAt: broadcastEntry.createdAt,
            errorCode: broadcastEntry.errorCode,
            errorMessage: broadcastEntry.errorMessage,
          }
        : null;

      let lastMessage: ContactLastMessageSummary | null = null;
      if (broadcastEntry && directEntry) {
        if (directEntry.sortTs > broadcastEntry.sortTs) {
          lastMessage = {
            source: 'message',
            status: directEntry.status,
            sentAt: directEntry.sentAt,
            errorCode: directEntry.errorCode,
            errorMessage: directEntry.errorMessage,
          };
        } else {
          lastMessage = {
            source: 'broadcast',
            status: broadcastEntry.status,
            sentAt: broadcastEntry.sentAt ?? broadcastEntry.createdAt,
            errorCode: broadcastEntry.errorCode,
            errorMessage: broadcastEntry.errorMessage,
          };
        }
      } else if (broadcastEntry) {
        lastMessage = {
          source: 'broadcast',
          status: broadcastEntry.status,
          sentAt: broadcastEntry.sentAt ?? broadcastEntry.createdAt,
          errorCode: broadcastEntry.errorCode,
          errorMessage: broadcastEntry.errorMessage,
        };
      } else if (directEntry) {
        lastMessage = {
          source: 'message',
          status: directEntry.status,
          sentAt: directEntry.sentAt,
          errorCode: directEntry.errorCode,
          errorMessage: directEntry.errorMessage,
        };
      }

      result.set(id, { lastBroadcast, lastMessage });
    }
  }

  return result;
}

async function fetchBroadcastContactIds(
  supabase: SupabaseClient,
  accountId: string,
  broadcastId: string
): Promise<Set<string> | null> {
  const { data: broadcast, error: bErr } = await supabase
    .from('broadcasts')
    .select('id')
    .eq('id', broadcastId)
    .eq('account_id', accountId)
    .maybeSingle();

  if (bErr) throw bErr;
  if (!broadcast) return null;

  const ids = new Set<string>();
  let offset = 0;
  while (true) {
    const { data, error } = await supabase
      .from('broadcast_recipients')
      .select('contact_id')
      .eq('broadcast_id', broadcastId)
      .not('contact_id', 'is', null)
      .order('id', { ascending: true })
      .range(offset, offset + RPC_PAGE_SIZE - 1);

    if (error) throw error;
    const rows = (data ?? []) as { contact_id: string | null }[];
    for (const row of rows) {
      if (row.contact_id) ids.add(row.contact_id);
    }
    if (rows.length < RPC_PAGE_SIZE) break;
    offset += RPC_PAGE_SIZE;
  }

  return ids;
}

async function fetchAllBaseMatchingContacts(
  supabase: SupabaseClient,
  accountId: string,
  search: string,
  tagIds: string[],
  allowedIds: Set<string> | null
): Promise<Contact[]> {
  if (allowedIds && allowedIds.size === 0) {
    return [];
  }

  const collected: Contact[] = [];

  if (tagIds.length > 0) {
    let offset = 0;
    const seenIds = new Set<string>();
    while (true) {
      const { data, error } = await supabase.rpc('filter_contacts_by_tags', {
        p_tag_ids: tagIds,
        p_search: contactSearchPattern(search),
        p_limit: RPC_PAGE_SIZE,
        p_offset: offset,
      });
      if (error) throw error;

      const rows = (data ?? []) as { contact: Contact; total_count: number }[];
      for (const row of rows) {
        const contact = row.contact;
        if (!contact || seenIds.has(contact.id)) continue;
        if (allowedIds && !allowedIds.has(contact.id)) continue;
        seenIds.add(contact.id);
        collected.push(contact);
      }
      if (rows.length < RPC_PAGE_SIZE) break;
      offset += RPC_PAGE_SIZE;
    }
    return collected;
  }

  const searchExpr = contactSearchFilter(search, { includeEmail: true });

  if (allowedIds) {
    const idList = Array.from(allowedIds);
    for (const chunk of chunkList(idList, DELIVERY_META_CHUNK_SIZE)) {
      let query = supabase
        .from('contacts')
        .select('*')
        .eq('account_id', accountId)
        .in('id', chunk);
      if (searchExpr) query = query.or(searchExpr);
      const { data, error } = await query;
      if (error) throw error;
      collected.push(...((data ?? []) as Contact[]));
    }
    collected.sort((a, b) => {
      const diff = parseTimestamp(b.created_at) - parseTimestamp(a.created_at);
      if (diff !== 0) return diff;
      return a.id.localeCompare(b.id);
    });
    return collected;
  }

  let offset = 0;
  while (true) {
    let query = supabase
      .from('contacts')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .order('id', { ascending: true })
      .range(offset, offset + RPC_PAGE_SIZE - 1);

    if (searchExpr) query = query.or(searchExpr);
    const { data, error } = await query;
    if (error) throw error;

    const rows = (data ?? []) as Contact[];
    collected.push(...rows);
    if (rows.length < RPC_PAGE_SIZE) break;
    offset += RPC_PAGE_SIZE;
  }

  return collected;
}

async function hydrateTagsMapForContacts(
  supabase: SupabaseClient,
  accountId: string,
  contactIds: string[]
): Promise<Map<string, Tag[]>> {
  const out = new Map<string, Tag[]>();
  if (contactIds.length === 0) return out;

  const [tagsRes, contactTagsRes] = await Promise.all([
    supabase.from('tags').select('*').eq('account_id', accountId),
    supabase
      .from('contact_tags')
      .select('contact_id, tag_id')
      .in('contact_id', contactIds),
  ]);

  if (tagsRes.error) throw tagsRes.error;
  if (contactTagsRes.error) throw contactTagsRes.error;

  const tagsById = new Map<string, Tag>();
  for (const tag of (tagsRes.data ?? []) as Tag[]) {
    tagsById.set(tag.id, tag);
  }

  for (const row of (contactTagsRes.data ?? []) as {
    contact_id: string;
    tag_id: string;
  }[]) {
    const tag = tagsById.get(row.tag_id);
    if (!tag) continue;
    const list = out.get(row.contact_id) ?? [];
    list.push(tag);
    out.set(row.contact_id, list);
  }

  return out;
}

/**
 * Queries contacts with pagination (25 / 50 / 100 per page), combining search,
 * tag filters, broadcast filter, and last-message-send-status filter, and
 * enriches each row with `tags`, `lastBroadcast`, and `lastMessage`.
 */
export async function queryContactsWithMeta(
  supabase: SupabaseClient,
  input: QueryContactsListInput
): Promise<QueryContactsListResult> {
  const pageSize = normalizePageSize(input.pageSize);
  let page = Math.max(0, Math.floor(input.page ?? 0));

  const search = sanitizeContactSearch(input.filters?.search ?? '');
  const tagIds = Array.from(
    new Set((input.filters?.tagIds ?? []).filter(isUuid))
  );
  const broadcastId =
    input.filters?.broadcastId && isUuid(input.filters.broadcastId)
      ? input.filters.broadcastId
      : undefined;
  const lastMessageStatus =
    input.filters?.lastMessageStatus &&
    VALID_LAST_MESSAGE_STATUS_FILTERS.has(input.filters.lastMessageStatus)
      ? input.filters.lastMessageStatus
      : undefined;

  // Fast path: SQL-level pagination when neither broadcast nor status filter is active
  if (!broadcastId && !lastMessageStatus) {
    let contactRows: Contact[] = [];
    let totalCount = 0;
    let countIsExact = true;

    for (let attempt = 0; attempt < 2; attempt++) {
      const from = page * pageSize;
      const to = from + pageSize - 1;

      if (tagIds.length > 0) {
        const { data, error } = await supabase.rpc('filter_contacts_by_tags', {
          p_tag_ids: tagIds,
          p_search: contactSearchPattern(search),
          p_limit: pageSize,
          p_offset: from,
        });
        if (error) throw error;

        const rows = (data ?? []) as { contact: Contact; total_count: number }[];
        contactRows = rows.map((r) => r.contact);
        totalCount = rows.length > 0 ? Number(rows[0].total_count) : 0;
        countIsExact = rows.length > 0;
      } else {
        let query = supabase
          .from('contacts')
          .select('*', { count: 'exact' })
          .eq('account_id', input.accountId)
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to);

        const searchExpr = contactSearchFilter(search, { includeEmail: true });
        if (searchExpr) query = query.or(searchExpr);

        const { data, count, error } = await query;
        const clamped = error ? pageAfterRangeError(page, pageSize, error) : null;
        if (clamped !== null && clamped !== page) {
          page = clamped;
          continue;
        }
        if (error) throw error;
        contactRows = (data ?? []) as Contact[];
        totalCount = count ?? 0;
        countIsExact = true;
      }

      const boundedPage = pageAfterShrink(
        page,
        totalCount,
        pageSize,
        countIsExact
      );
      if (contactRows.length === 0 && boundedPage !== page) {
        page = boundedPage;
        continue;
      }
      break;
    }

    if (contactRows.length === 0) {
      return { contacts: [], totalCount, page, pageSize };
    }

    const ids = contactRows.map((c) => c.id);
    const [tagsByContact, metaByContact] = await Promise.all([
      hydrateTagsMapForContacts(supabase, input.accountId, ids),
      hydrateContactsDeliveryMeta(supabase, input.accountId, ids),
    ]);

    const enriched: ContactWithDeliveryMeta[] = contactRows.map((c) => {
      const meta = metaByContact.get(c.id);
      return {
        ...c,
        tags: tagsByContact.get(c.id) ?? [],
        lastBroadcast: meta?.lastBroadcast ?? null,
        lastMessage: meta?.lastMessage ?? null,
      };
    });

    return { contacts: enriched, totalCount, page, pageSize };
  }

  // Combined filter path (broadcastId and/or lastMessageStatus + search + tagIds)
  let broadcastContactIds: Set<string> | null = null;
  if (broadcastId) {
    broadcastContactIds = await fetchBroadcastContactIds(
      supabase,
      input.accountId,
      broadcastId
    );
    if (!broadcastContactIds || broadcastContactIds.size === 0) {
      return { contacts: [], totalCount: 0, page: 0, pageSize };
    }
  }

  const baseCandidates = await fetchAllBaseMatchingContacts(
    supabase,
    input.accountId,
    search,
    tagIds,
    broadcastContactIds
  );

  if (baseCandidates.length === 0) {
    return { contacts: [], totalCount: 0, page: 0, pageSize };
  }

  let filteredCandidates: Contact[] = baseCandidates;
  let preHydratedMeta: Map<string, ContactDeliveryMeta> | null = null;

  if (lastMessageStatus) {
    preHydratedMeta = await hydrateContactsDeliveryMeta(
      supabase,
      input.accountId,
      baseCandidates.map((c) => c.id)
    );
    filteredCandidates = baseCandidates.filter((c) =>
      matchesLastMessageStatus(preHydratedMeta?.get(c.id), lastMessageStatus)
    );
  }

  const totalCount = filteredCandidates.length;
  if (totalCount === 0) {
    return { contacts: [], totalCount: 0, page: 0, pageSize };
  }

  const maxPage = Math.max(0, Math.ceil(totalCount / pageSize) - 1);
  if (page > maxPage) page = maxPage;

  const from = page * pageSize;
  const pageContacts = filteredCandidates.slice(from, from + pageSize);
  const pageIds = pageContacts.map((c) => c.id);

  const [tagsByContact, metaByContact] = await Promise.all([
    hydrateTagsMapForContacts(supabase, input.accountId, pageIds),
    preHydratedMeta
      ? Promise.resolve(preHydratedMeta)
      : hydrateContactsDeliveryMeta(supabase, input.accountId, pageIds),
  ]);

  const enriched: ContactWithDeliveryMeta[] = pageContacts.map((c) => {
    const meta = metaByContact.get(c.id);
    return {
      ...c,
      tags: tagsByContact.get(c.id) ?? [],
      lastBroadcast: meta?.lastBroadcast ?? null,
      lastMessage: meta?.lastMessage ?? null,
    };
  });

  return { contacts: enriched, totalCount, page, pageSize };
}

/**
 * Resolves all contact IDs matching `filters` within `accountId` for
 * "Select all matching" bulk operations.
 */
export async function resolveFilteredContactIds(
  supabase: SupabaseClient,
  accountId: string,
  filters: BulkContactFilterScope,
  excludedIds: string[] = []
): Promise<string[]> {
  const excluded = new Set(excludedIds.filter(isUuid));
  const search = sanitizeContactSearch(filters.search ?? '');
  const tagIds = Array.from(new Set((filters.tagIds ?? []).filter(isUuid)));
  const broadcastId =
    filters.broadcastId && isUuid(filters.broadcastId)
      ? filters.broadcastId
      : undefined;
  const lastMessageStatus =
    filters.lastMessageStatus &&
    VALID_LAST_MESSAGE_STATUS_FILTERS.has(filters.lastMessageStatus)
      ? filters.lastMessageStatus
      : undefined;

  let broadcastContactIds: Set<string> | null = null;
  if (broadcastId) {
    broadcastContactIds = await fetchBroadcastContactIds(
      supabase,
      accountId,
      broadcastId
    );
    if (!broadcastContactIds || broadcastContactIds.size === 0) {
      return [];
    }
  }

  const baseCandidates = await fetchAllBaseMatchingContacts(
    supabase,
    accountId,
    search,
    tagIds,
    broadcastContactIds
  );

  if (baseCandidates.length === 0) return [];

  let candidateIds = baseCandidates.map((c) => c.id);
  if (lastMessageStatus) {
    const metaMap = await hydrateContactsDeliveryMeta(
      supabase,
      accountId,
      candidateIds
    );
    candidateIds = candidateIds.filter((id) =>
      matchesLastMessageStatus(metaMap.get(id), lastMessageStatus)
    );
  }

  return Array.from(new Set(candidateIds.filter((id) => !excluded.has(id))));
}
