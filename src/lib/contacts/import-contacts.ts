import type { SupabaseClient } from '@supabase/supabase-js';
import { isUuid } from '@/lib/api/v1/pagination';
import { type AccountRole, hasMinRole } from '@/lib/auth/roles';
import { BULK_CHUNK_SIZE, chunkArray } from '@/lib/contacts/bulk-update';
import { isUniqueViolation, normalizeKey } from '@/lib/contacts/dedupe';
import {
  assignImportedContactTags,
  resolveImportTagIds,
} from '@/lib/contacts/resolve-import-tags';
import type { CustomField, ImportDuplicateMode } from '@/types';

const INSERT_CHUNK_SIZE = 50;
const CUSTOM_UPSERT_CHUNK_SIZE = 500;

export interface ImportContactInputRow {
  phone: string;
  name?: string;
  email?: string;
  company?: string;
  tagsList?: string[];
  customValuesById?: Record<string, string>;
  newCustomValuesByName?: Record<string, string>;
}

export interface NormalizedImportEntry {
  phone: string;
  phoneNormalized: string;
  name?: string;
  email?: string;
  company?: string;
  tagsList: string[];
  customValues: Record<string, string>;
}

export interface ImportContactsInput {
  accountId: string;
  userId: string;
  role: AccountRole;
  rows: ImportContactInputRow[];
  duplicateMode: ImportDuplicateMode;
  newCustomFieldNames?: string[];
}

export interface ImportContactsResult {
  importedCount: number;
  updatedCount: number;
  skippedCount: number;
  invalidCount: number;
  createdCustomFields: CustomField[];
  ignoredNewCustomFields: string[];
}

interface ExistingContactSnapshot {
  id: string;
  phone: string;
  phone_normalized: string;
  name: string | null;
  email: string | null;
  company: string | null;
}

function isBlank(val: string | null | undefined): boolean {
  return val === null || val === undefined || val.trim().length === 0;
}

/**
 * Normalizes and collapses in-file duplicates strictly by `phone_normalized`
 * (digits-only) so formatting differences such as `+91...` vs `91...`
 * map to the same normalized contact entry.
 */
export function collapseImportRowsByPhone(
  rows: ImportContactInputRow[],
  duplicateMode: ImportDuplicateMode,
  resolvedNewFieldMap: Map<string, string>,
  validCustomFieldIds: Set<string>
): {
  entries: NormalizedImportEntry[];
  invalidCount: number;
  inFileSkippedCount: number;
} {
  const byPhone = new Map<string, NormalizedImportEntry>();
  let invalidCount = 0;
  let inFileSkippedCount = 0;

  for (const raw of rows) {
    const phone = raw.phone?.trim() ?? '';
    const phoneNormalized = normalizeKey(phone);
    if (!phone || !phoneNormalized) {
      invalidCount++;
      continue;
    }

    const customValues: Record<string, string> = {};
    for (const [fieldId, val] of Object.entries(raw.customValuesById ?? {})) {
      const trimmed = val?.trim();
      if (trimmed && validCustomFieldIds.has(fieldId)) {
        customValues[fieldId] = trimmed;
      }
    }
    for (const [fieldName, val] of Object.entries(
      raw.newCustomValuesByName ?? {}
    )) {
      const trimmed = val?.trim();
      const resolvedId = resolvedNewFieldMap.get(
        fieldName.trim().toLowerCase()
      );
      if (trimmed && resolvedId) {
        customValues[resolvedId] = trimmed;
      }
    }

    const tagsList = Array.from(
      new Set((raw.tagsList ?? []).map((t) => t.trim()).filter(Boolean))
    );

    const existing = byPhone.get(phoneNormalized);
    if (!existing) {
      byPhone.set(phoneNormalized, {
        phone,
        phoneNormalized,
        name: raw.name?.trim() || undefined,
        email: raw.email?.trim() || undefined,
        company: raw.company?.trim() || undefined,
        tagsList,
        customValues,
      });
      continue;
    }

    if (duplicateMode === 'skip') {
      inFileSkippedCount++;
      continue;
    }

    if (duplicateMode === 'fill_empty') {
      if (!existing.name && raw.name?.trim()) existing.name = raw.name.trim();
      if (!existing.email && raw.email?.trim())
        existing.email = raw.email.trim();
      if (!existing.company && raw.company?.trim())
        existing.company = raw.company.trim();
      for (const [k, v] of Object.entries(customValues)) {
        if (!existing.customValues[k]) existing.customValues[k] = v;
      }
      const mergedTags = new Set([...existing.tagsList, ...tagsList]);
      existing.tagsList = Array.from(mergedTags);
      continue;
    }

    // overwrite within CSV batch
    existing.phone = phone;
    if (raw.name?.trim()) existing.name = raw.name.trim();
    if (raw.email?.trim()) existing.email = raw.email.trim();
    if (raw.company?.trim()) existing.company = raw.company.trim();
    for (const [k, v] of Object.entries(customValues)) {
      existing.customValues[k] = v;
    }
    const mergedTags = new Set([...existing.tagsList, ...tagsList]);
    existing.tagsList = Array.from(mergedTags);
  }

  return {
    entries: Array.from(byPhone.values()),
    invalidCount,
    inFileSkippedCount,
  };
}

/**
 * Resolves existing custom fields and optionally creates new custom fields for
 * admin+ roles. Non-admin callers have uncreated custom field names returned
 * in `ignoredNewCustomFields` without failing the import.
 */
async function resolveImportCustomFields(
  supabase: SupabaseClient,
  accountId: string,
  userId: string,
  role: AccountRole,
  requestedNewNames: string[]
): Promise<{
  validFieldIds: Set<string>;
  resolvedNewByLowerName: Map<string, string>;
  createdCustomFields: CustomField[];
  ignoredNewCustomFields: string[];
}> {
  const { data: existingRows, error } = await supabase
    .from('custom_fields')
    .select('id, user_id, account_id, field_name, field_type, field_options, created_at')
    .eq('account_id', accountId);
  if (error) throw error;

  const validFieldIds = new Set<string>();
  const existingByLower = new Map<string, CustomField>();
  for (const cf of (existingRows ?? []) as CustomField[]) {
    validFieldIds.add(cf.id);
    existingByLower.set(cf.field_name.trim().toLowerCase(), cf);
  }

  const resolvedNewByLowerName = new Map<string, string>();
  const toCreate: string[] = [];
  const seenRequested = new Set<string>();

  for (const rawName of requestedNewNames) {
    const trimmed = rawName.trim();
    const lower = trimmed.toLowerCase();
    if (!trimmed || seenRequested.has(lower)) continue;
    seenRequested.add(lower);

    const match = existingByLower.get(lower);
    if (match) {
      resolvedNewByLowerName.set(lower, match.id);
    } else {
      toCreate.push(trimmed);
    }
  }

  const createdCustomFields: CustomField[] = [];
  const ignoredNewCustomFields: string[] = [];

  if (toCreate.length > 0) {
    if (!hasMinRole(role, 'admin')) {
      ignoredNewCustomFields.push(...toCreate);
    } else {
      const insertPayload = toCreate.map((fieldName) => ({
        account_id: accountId,
        user_id: userId,
        field_name: fieldName,
        field_type: 'text',
      }));
      const { data: inserted, error: insErr } = await supabase
        .from('custom_fields')
        .insert(insertPayload)
        .select('id, user_id, account_id, field_name, field_type, field_options, created_at');

      if (insErr) {
        // Non-fatal fallback: ignore new fields if creation fails (e.g., policy/race)
        ignoredNewCustomFields.push(...toCreate);
      } else {
        for (const cf of (inserted ?? []) as CustomField[]) {
          validFieldIds.add(cf.id);
          resolvedNewByLowerName.set(cf.field_name.trim().toLowerCase(), cf.id);
          createdCustomFields.push(cf);
        }
      }
    }
  }

  return {
    validFieldIds,
    resolvedNewByLowerName,
    createdCustomFields,
    ignoredNewCustomFields,
  };
}

/**
 * Imports contacts with mapped standard fields, tags, and custom fields,
 * deduplicating strictly on `phone_normalized`.
 */
export async function importMappedContacts(
  supabase: SupabaseClient,
  input: ImportContactsInput
): Promise<ImportContactsResult> {
  const { accountId, userId, role, rows, duplicateMode } = input;

  const newFieldNameCandidates = new Set<string>(
    (input.newCustomFieldNames ?? []).map((n) => n.trim()).filter(Boolean)
  );
  for (const row of rows) {
    for (const key of Object.keys(row.newCustomValuesByName ?? {})) {
      if (key.trim()) newFieldNameCandidates.add(key.trim());
    }
  }

  const {
    validFieldIds,
    resolvedNewByLowerName,
    createdCustomFields,
    ignoredNewCustomFields,
  } = await resolveImportCustomFields(
    supabase,
    accountId,
    userId,
    role,
    Array.from(newFieldNameCandidates)
  );

  // Filter any explicit customFieldIds that are valid UUIDs and belong to account
  const normalizedRows = rows.map((row) => ({
    ...row,
    customValuesById: Object.fromEntries(
      Object.entries(row.customValuesById ?? {}).filter(([k]) => isUuid(k))
    ),
  }));

  const { entries, invalidCount, inFileSkippedCount } =
    collapseImportRowsByPhone(
      normalizedRows,
      duplicateMode,
      resolvedNewByLowerName,
      validFieldIds
    );

  if (entries.length === 0) {
    return {
      importedCount: 0,
      updatedCount: 0,
      skippedCount: inFileSkippedCount,
      invalidCount,
      createdCustomFields,
      ignoredNewCustomFields,
    };
  }

  // Match existing contacts consistently on phone_normalized
  const existingByNormalized = new Map<string, ExistingContactSnapshot>();
  const normalizedPhones = entries.map((e) => e.phoneNormalized);

  for (const phoneChunk of chunkArray(normalizedPhones, BULK_CHUNK_SIZE)) {
    const { data, error } = await supabase
      .from('contacts')
      .select('id, phone, phone_normalized, name, email, company')
      .eq('account_id', accountId)
      .in('phone_normalized', phoneChunk);
    if (error) throw error;

    for (const row of (data ?? []) as ExistingContactSnapshot[]) {
      if (row.phone_normalized) {
        existingByNormalized.set(row.phone_normalized, row);
      }
    }
  }

  const toInsert: NormalizedImportEntry[] = [];
  const toUpdate: {
    entry: NormalizedImportEntry;
    existing: ExistingContactSnapshot;
  }[] = [];
  let dbSkippedCount = 0;

  for (const entry of entries) {
    const existing = existingByNormalized.get(entry.phoneNormalized);
    if (!existing) {
      toInsert.push(entry);
    } else if (duplicateMode === 'skip') {
      dbSkippedCount++;
    } else {
      toUpdate.push({ entry, existing });
    }
  }

  let importedCount = 0;
  let updatedCount = 0;
  const customValueUpserts: {
    contact_id: string;
    custom_field_id: string;
    value: string;
  }[] = [];
  const tagAssignments: { contactId: string; tagNames: string[] }[] = [];
  const allTagNames = new Set<string>();

  // 1. Insert new contacts in chunks of 50
  for (const chunk of chunkArray(toInsert, INSERT_CHUNK_SIZE)) {
    const payload = chunk.map((entry) => ({
      user_id: userId,
      account_id: accountId,
      phone: entry.phone,
      name: entry.name ?? null,
      email: entry.email ?? null,
      company: entry.company ?? null,
    }));

    const { data: insertedRows, error: insertErr } = await supabase
      .from('contacts')
      .insert(payload)
      .select('id, phone_normalized');

    if (insertErr) {
      if (!isUniqueViolation(insertErr)) {
        throw insertErr;
      }
      // Fallback row-by-row if a concurrent import created one of these phones
      for (const entry of chunk) {
        const { data: singleInserted, error: singleErr } = await supabase
          .from('contacts')
          .insert({
            user_id: userId,
            account_id: accountId,
            phone: entry.phone,
            name: entry.name ?? null,
            email: entry.email ?? null,
            company: entry.company ?? null,
          })
          .select('id')
          .single();

        if (singleErr) {
          if (isUniqueViolation(singleErr)) {
            dbSkippedCount++;
            continue;
          }
          throw singleErr;
        }
        const contactId = (singleInserted as { id: string }).id;
        importedCount++;
        for (const [fieldId, value] of Object.entries(entry.customValues)) {
          customValueUpserts.push({
            contact_id: contactId,
            custom_field_id: fieldId,
            value,
          });
        }
        if (entry.tagsList.length > 0) {
          tagAssignments.push({ contactId, tagNames: entry.tagsList });
          for (const t of entry.tagsList) allTagNames.add(t);
        }
      }
      continue;
    }

    const entryByNormalized = new Map(
      chunk.map((e) => [e.phoneNormalized, e] as const)
    );
    for (const inserted of (insertedRows ?? []) as {
      id: string;
      phone_normalized: string;
    }[]) {
      importedCount++;
      const matchedEntry = entryByNormalized.get(inserted.phone_normalized);
      if (!matchedEntry) continue;

      for (const [fieldId, value] of Object.entries(
        matchedEntry.customValues
      )) {
        customValueUpserts.push({
          contact_id: inserted.id,
          custom_field_id: fieldId,
          value,
        });
      }
      if (matchedEntry.tagsList.length > 0) {
        tagAssignments.push({
          contactId: inserted.id,
          tagNames: matchedEntry.tagsList,
        });
        for (const t of matchedEntry.tagsList) allTagNames.add(t);
      }
    }
  }

  // 2. Update existing matched contacts (fill_empty or overwrite)
  if (toUpdate.length > 0) {
    const existingCustomByKey = new Map<string, string>();
    if (duplicateMode === 'fill_empty') {
      const updateContactIds = toUpdate.map((item) => item.existing.id);
      const customFieldIds = Array.from(validFieldIds);
      if (customFieldIds.length > 0) {
        for (const idChunk of chunkArray(updateContactIds, BULK_CHUNK_SIZE)) {
          const { data: cvRows, error: cvErr } = await supabase
            .from('contact_custom_values')
            .select('contact_id, custom_field_id, value')
            .in('contact_id', idChunk)
            .in('custom_field_id', customFieldIds);
          if (cvErr) throw cvErr;
          for (const row of (cvRows ?? []) as {
            contact_id: string;
            custom_field_id: string;
            value: string | null;
          }[]) {
            if (!isBlank(row.value)) {
              existingCustomByKey.set(
                `${row.contact_id}:${row.custom_field_id}`,
                row.value as string
              );
            }
          }
        }
      }
    }

    const now = new Date().toISOString();
    for (const { entry, existing } of toUpdate) {
      const patch: Record<string, string> = {};
      if (duplicateMode === 'fill_empty') {
        if (isBlank(existing.name) && entry.name) patch.name = entry.name;
        if (isBlank(existing.email) && entry.email) patch.email = entry.email;
        if (isBlank(existing.company) && entry.company)
          patch.company = entry.company;
      } else {
        if (entry.name) patch.name = entry.name;
        if (entry.email) patch.email = entry.email;
        if (entry.company) patch.company = entry.company;
      }

      let contactTouched = false;
      if (Object.keys(patch).length > 0) {
        const { error: updErr } = await supabase
          .from('contacts')
          .update({ ...patch, updated_at: now })
          .eq('account_id', accountId)
          .eq('id', existing.id);
        if (updErr) throw updErr;
        contactTouched = true;
      }

      for (const [fieldId, value] of Object.entries(entry.customValues)) {
        if (
          duplicateMode === 'fill_empty' &&
          existingCustomByKey.has(`${existing.id}:${fieldId}`)
        ) {
          continue;
        }
        customValueUpserts.push({
          contact_id: existing.id,
          custom_field_id: fieldId,
          value,
        });
        contactTouched = true;
      }

      if (entry.tagsList.length > 0) {
        tagAssignments.push({
          contactId: existing.id,
          tagNames: entry.tagsList,
        });
        for (const t of entry.tagsList) allTagNames.add(t);
        contactTouched = true;
      }

      if (contactTouched) {
        updatedCount++;
      } else {
        dbSkippedCount++;
      }
    }
  }

  // 3. Persist custom field values in chunks
  for (const cvChunk of chunkArray(
    customValueUpserts,
    CUSTOM_UPSERT_CHUNK_SIZE
  )) {
    const { error: cvUpsertErr } = await supabase
      .from('contact_custom_values')
      .upsert(cvChunk, { onConflict: 'contact_id,custom_field_id' });
    if (cvUpsertErr) throw cvUpsertErr;
  }

  // 4. Resolve and assign tags cleanly without clobbering unrelated tags
  if (tagAssignments.length > 0 && allTagNames.size > 0) {
    const { tagIdByKey } = await resolveImportTagIds(supabase, {
      accountId,
      userId,
      tagNames: Array.from(allTagNames),
      canCreateTags: hasMinRole(role, 'admin'),
    });
    if (tagIdByKey.size > 0) {
      await assignImportedContactTags(supabase, tagAssignments, tagIdByKey);
    }
  }

  return {
    importedCount,
    updatedCount,
    skippedCount: inFileSkippedCount + dbSkippedCount,
    invalidCount,
    createdCustomFields,
    ignoredNewCustomFields,
  };
}
