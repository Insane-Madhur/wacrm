import type { SupabaseClient } from '@supabase/supabase-js';
import { isUuid } from '@/lib/api/v1/pagination';
import { contactSearchFilter, sanitizeContactSearch } from '@/lib/contacts/search-filter';
import { addContactTagAndDispatch } from '@/lib/contacts/tag-events';
import type {
  BulkContactFilterScope,
  BulkContactStandardFields,
  BulkFieldUpdateMode,
  DeliverabilityStatus,
} from '@/types';

export const BULK_CHUNK_SIZE = 100;
const UPSERT_CHUNK_SIZE = 500;
const TAG_DISPATCH_CONCURRENCY = 20;
const FILTER_PAGE_SIZE = 1000;

const VALID_DELIVERABILITY_STATUSES = new Set<DeliverabilityStatus>([
  'valid',
  'undeliverable',
  'ecosystem_throttled',
]);

export type BulkTargetSpec =
  | { mode: 'ids'; ids: string[] }
  | {
      mode: 'filter';
      filter: BulkContactFilterScope;
      excludedIds?: string[];
    };

export interface BulkUpdateFieldsInput {
  accountId: string;
  contactIds: string[];
  standardFields?: BulkContactStandardFields;
  customFields?: Record<string, string>;
  mode: BulkFieldUpdateMode;
}

export interface BulkUpdateFieldsResult {
  updatedCount: number;
  standardFieldsUpdated: number;
  customValuesUpserted: number;
  customValuesCleared: number;
}

export interface BulkManageTagsInput {
  accountId: string;
  contactIds: string[];
  addTagIds?: string[];
  removeTagIds?: string[];
}

export interface BulkManageTagsResult {
  processedContacts: number;
  tagsAdded: number;
  tagsRemoved: number;
}

export function chunkArray<T>(items: T[], size = BULK_CHUNK_SIZE): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function isEmptyString(value: string | null | undefined): boolean {
  return value === null || value === undefined || value.trim().length === 0;
}

/**
 * Resolves explicit contact IDs or filter criteria (matching search + tag filters)
 * into a deduplicated list of contact IDs scoped to `accountId`.
 */
export async function resolveTargetContactIds(
  supabase: SupabaseClient,
  accountId: string,
  target: BulkTargetSpec
): Promise<string[]> {
  if (target.mode === 'ids') {
    const validIds = Array.from(new Set(target.ids.filter(isUuid)));
    if (validIds.length === 0) return [];

    const verified: string[] = [];
    for (const chunk of chunkArray(validIds)) {
      const { data, error } = await supabase
        .from('contacts')
        .select('id')
        .eq('account_id', accountId)
        .in('id', chunk);

      if (error) throw error;
      for (const row of data ?? []) {
        verified.push((row as { id: string }).id);
      }
    }
    return verified;
  }

  const excluded = new Set((target.excludedIds ?? []).filter(isUuid));
  const tagIds = Array.from(
    new Set((target.filter.tagIds ?? []).filter(isUuid))
  );
  const search = sanitizeContactSearch(target.filter.search ?? '');
  const collected: string[] = [];

  let offset = 0;
  while (true) {
    if (tagIds.length > 0) {
      const { data, error } = await supabase.rpc('filter_contacts_by_tags', {
        p_tag_ids: tagIds,
        p_search: search || null,
        p_limit: FILTER_PAGE_SIZE,
        p_offset: offset,
      });
      if (error) throw error;
      const rows = (data ?? []) as { id: string }[];
      for (const row of rows) {
        if (!excluded.has(row.id)) {
          collected.push(row.id);
        }
      }
      if (rows.length < FILTER_PAGE_SIZE) break;
    } else {
      let query = supabase
        .from('contacts')
        .select('id')
        .eq('account_id', accountId)
        .order('id', { ascending: true })
        .range(offset, offset + FILTER_PAGE_SIZE - 1);

      const filterExpr = search ? contactSearchFilter(search) : null;
      if (filterExpr) {
        query = query.or(filterExpr);
      }

      const { data, error } = await query;
      if (error) throw error;
      const rows = (data ?? []) as { id: string }[];
      for (const row of rows) {
        if (!excluded.has(row.id)) {
          collected.push(row.id);
        }
      }
      if (rows.length < FILTER_PAGE_SIZE) break;
    }

    offset += FILTER_PAGE_SIZE;
  }

  return Array.from(new Set(collected));
}

interface ExistingStandardRow {
  id: string;
  name: string | null;
  email: string | null;
  company: string | null;
  deliverability_status: string | null;
}

/**
 * Pure helper that computes which standard-column updates apply to a single
 * contact row under `overwrite` vs `fill_empty` mode.
 */
export function buildStandardPatchForRow(
  existing: ExistingStandardRow | null,
  standardFields: BulkContactStandardFields,
  mode: BulkFieldUpdateMode
): Record<string, string | null> | null {
  const patch: Record<string, string | null> = {};

  const applyText = (
    key: 'name' | 'email' | 'company',
    incoming: string | undefined
  ) => {
    if (incoming === undefined) return;
    const trimmed = incoming.trim();
    if (mode === 'fill_empty') {
      if (!trimmed) return;
      if (!existing || isEmptyString(existing[key])) {
        patch[key] = trimmed;
      }
    } else {
      patch[key] = trimmed.length > 0 ? trimmed : null;
    }
  };

  applyText('name', standardFields.name);
  applyText('email', standardFields.email);
  applyText('company', standardFields.company);

  if (
    standardFields.deliverability_status !== undefined &&
    VALID_DELIVERABILITY_STATUSES.has(standardFields.deliverability_status)
  ) {
    if (mode === 'fill_empty') {
      if (!existing || isEmptyString(existing.deliverability_status)) {
        patch.deliverability_status = standardFields.deliverability_status;
      }
    } else {
      patch.deliverability_status = standardFields.deliverability_status;
    }
  }

  return Object.keys(patch).length > 0 ? patch : null;
}

/**
 * Updates standard contact fields and/or dynamic custom field values in batches
 * for the specified contacts within `accountId`.
 */
export async function bulkUpdateContactFields(
  supabase: SupabaseClient,
  input: BulkUpdateFieldsInput
): Promise<BulkUpdateFieldsResult> {
  const { accountId, contactIds, standardFields, customFields, mode } = input;
  if (contactIds.length === 0) {
    return {
      updatedCount: 0,
      standardFieldsUpdated: 0,
      customValuesUpserted: 0,
      customValuesCleared: 0,
    };
  }

  let standardFieldsUpdated = 0;
  let customValuesUpserted = 0;
  let customValuesCleared = 0;
  const touchedContactIds = new Set<string>();

  const hasStandardUpdate = Boolean(
    standardFields &&
      (standardFields.name !== undefined ||
        standardFields.email !== undefined ||
        standardFields.company !== undefined ||
        standardFields.deliverability_status !== undefined)
  );

  // 1. Standard contact fields
  if (hasStandardUpdate && standardFields) {
    if (mode === 'overwrite') {
      const patch = buildStandardPatchForRow(null, standardFields, 'overwrite');
      if (patch) {
        const now = new Date().toISOString();
        const fullPatch: Record<string, string | null> = {
          ...patch,
          updated_at: now,
        };
        if (patch.deliverability_status !== undefined) {
          fullPatch.deliverability_updated_at = now;
        }
        for (const chunk of chunkArray(contactIds)) {
          const { error } = await supabase
            .from('contacts')
            .update(fullPatch)
            .eq('account_id', accountId)
            .in('id', chunk);
          if (error) throw error;
          standardFieldsUpdated += chunk.length;
          for (const id of chunk) touchedContactIds.add(id);
        }
      }
    } else {
      // fill_empty: inspect current values and group contacts needing identical patches
      const now = new Date().toISOString();
      for (const chunk of chunkArray(contactIds)) {
        const { data, error } = await supabase
          .from('contacts')
          .select('id, name, email, company, deliverability_status')
          .eq('account_id', accountId)
          .in('id', chunk);
        if (error) throw error;

        const grouped = new Map<
          string,
          { patch: Record<string, string | null>; ids: string[] }
        >();

        for (const row of (data ?? []) as ExistingStandardRow[]) {
          const patch = buildStandardPatchForRow(
            row,
            standardFields,
            'fill_empty'
          );
          if (!patch) continue;
          const signature = JSON.stringify(patch);
          const entry = grouped.get(signature);
          if (entry) {
            entry.ids.push(row.id);
          } else {
            grouped.set(signature, { patch, ids: [row.id] });
          }
        }

        for (const { patch, ids } of grouped.values()) {
          const fullPatch: Record<string, string | null> = {
            ...patch,
            updated_at: now,
          };
          if (patch.deliverability_status !== undefined) {
            fullPatch.deliverability_updated_at = now;
          }
          const { error: updateErr } = await supabase
            .from('contacts')
            .update(fullPatch)
            .eq('account_id', accountId)
            .in('id', ids);
          if (updateErr) throw updateErr;
          standardFieldsUpdated += ids.length;
          for (const id of ids) touchedContactIds.add(id);
        }
      }
    }
  }

  // 2. Custom fields stored in contact_custom_values
  const rawCustomEntries = Object.entries(customFields ?? {}).filter(([id]) =>
    isUuid(id)
  );
  if (rawCustomEntries.length > 0) {
    const candidateFieldIds = rawCustomEntries.map(([id]) => id);
    const { data: validFieldRows, error: cfErr } = await supabase
      .from('custom_fields')
      .select('id')
      .eq('account_id', accountId)
      .in('id', candidateFieldIds);
    if (cfErr) throw cfErr;

    const validFieldIds = new Set(
      (validFieldRows ?? []).map((row) => (row as { id: string }).id)
    );
    const validEntries = rawCustomEntries.filter(([id]) =>
      validFieldIds.has(id)
    );

    if (validEntries.length > 0) {
      const validatedIds = validEntries.map(([id]) => id);
      for (const chunk of chunkArray(contactIds)) {
        const existingValues = new Map<string, string>();
        if (mode === 'fill_empty') {
          const { data: existingRows, error: valErr } = await supabase
            .from('contact_custom_values')
            .select('contact_id, custom_field_id, value')
            .in('contact_id', chunk)
            .in('custom_field_id', validatedIds);
          if (valErr) throw valErr;
          for (const row of (existingRows ?? []) as {
            contact_id: string;
            custom_field_id: string;
            value: string | null;
          }[]) {
            if (!isEmptyString(row.value)) {
              existingValues.set(
                `${row.contact_id}:${row.custom_field_id}`,
                row.value as string
              );
            }
          }
        }

        const upserts: {
          contact_id: string;
          custom_field_id: string;
          value: string;
        }[] = [];
        const fieldIdsToClear = new Set<string>();

        for (const [fieldId, rawVal] of validEntries) {
          const trimmed = rawVal.trim();
          if (mode === 'overwrite') {
            if (!trimmed) {
              fieldIdsToClear.add(fieldId);
              continue;
            }
            for (const contactId of chunk) {
              upserts.push({
                contact_id: contactId,
                custom_field_id: fieldId,
                value: trimmed,
              });
              touchedContactIds.add(contactId);
            }
          } else {
            if (!trimmed) continue;
            for (const contactId of chunk) {
              if (!existingValues.has(`${contactId}:${fieldId}`)) {
                upserts.push({
                  contact_id: contactId,
                  custom_field_id: fieldId,
                  value: trimmed,
                });
                touchedContactIds.add(contactId);
              }
            }
          }
        }

        for (const upsertChunk of chunkArray(upserts, UPSERT_CHUNK_SIZE)) {
          const { error: upsertErr } = await supabase
            .from('contact_custom_values')
            .upsert(upsertChunk, {
              onConflict: 'contact_id,custom_field_id',
            });
          if (upsertErr) throw upsertErr;
          customValuesUpserted += upsertChunk.length;
        }

        if (fieldIdsToClear.size > 0) {
          const clearIds = Array.from(fieldIdsToClear);
          const { error: delErr } = await supabase
            .from('contact_custom_values')
            .delete()
            .in('contact_id', chunk)
            .in('custom_field_id', clearIds);
          if (delErr) throw delErr;
          customValuesCleared += chunk.length * clearIds.length;
          for (const id of chunk) touchedContactIds.add(id);
        }
      }
    }
  }

  return {
    updatedCount: touchedContactIds.size,
    standardFieldsUpdated,
    customValuesUpserted,
    customValuesCleared,
  };
}

/**
 * Adds and/or removes specific tags across `contactIds` without overwriting
 * unrelated tags on any contact. Adding tags dispatches `tag_added` events.
 */
export async function bulkManageContactTags(
  supabase: SupabaseClient,
  input: BulkManageTagsInput
): Promise<BulkManageTagsResult> {
  const { accountId, contactIds } = input;
  const candidateAdd = Array.from(
    new Set((input.addTagIds ?? []).filter(isUuid))
  );
  const candidateRemove = Array.from(
    new Set((input.removeTagIds ?? []).filter(isUuid))
  ).filter((id) => !candidateAdd.includes(id));

  const allTagIds = Array.from(new Set([...candidateAdd, ...candidateRemove]));
  if (contactIds.length === 0 || allTagIds.length === 0) {
    return {
      processedContacts: contactIds.length,
      tagsAdded: 0,
      tagsRemoved: 0,
    };
  }

  const { data: tagRows, error: tagErr } = await supabase
    .from('tags')
    .select('id')
    .eq('account_id', accountId)
    .in('id', allTagIds);
  if (tagErr) throw tagErr;

  const validTagIds = new Set(
    (tagRows ?? []).map((row) => (row as { id: string }).id)
  );
  const addTagIds = candidateAdd.filter((id) => validTagIds.has(id));
  const removeTagIds = candidateRemove.filter((id) => validTagIds.has(id));

  let tagsAdded = 0;
  let tagsRemoved = 0;

  // Remove specified tags in chunks without touching unrelated tags
  if (removeTagIds.length > 0) {
    for (const chunk of chunkArray(contactIds)) {
      const { data: deletedRows, error: delErr } = await supabase
        .from('contact_tags')
        .delete()
        .in('contact_id', chunk)
        .in('tag_id', removeTagIds)
        .select('id');
      if (delErr) throw delErr;
      tagsRemoved += deletedRows?.length ?? 0;
    }
  }

  // Add specified tags and trigger tag_added automations safely
  if (addTagIds.length > 0) {
    const pairs: { contactId: string; tagId: string }[] = [];
    for (const contactId of contactIds) {
      for (const tagId of addTagIds) {
        pairs.push({ contactId, tagId });
      }
    }

    for (const batch of chunkArray(pairs, TAG_DISPATCH_CONCURRENCY)) {
      const results = await Promise.all(
        batch.map(({ contactId, tagId }) =>
          addContactTagAndDispatch({
            db: supabase,
            accountId,
            contactId,
            tagId,
          })
        )
      );
      for (const res of results) {
        if (res.added) tagsAdded++;
      }
    }
  }

  return {
    processedContacts: contactIds.length,
    tagsAdded,
    tagsRemoved,
  };
}

/**
 * Deletes contacts in chunks scoped strictly to `accountId`.
 */
export async function bulkDeleteContacts(
  supabase: SupabaseClient,
  accountId: string,
  contactIds: string[]
): Promise<number> {
  if (contactIds.length === 0) return 0;
  let deletedCount = 0;
  for (const chunk of chunkArray(contactIds)) {
    const { data, error } = await supabase
      .from('contacts')
      .delete()
      .eq('account_id', accountId)
      .in('id', chunk)
      .select('id');
    if (error) throw error;
    deletedCount += data?.length ?? 0;
  }
  return deletedCount;
}
