import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  bulkDeleteContacts,
  bulkManageContactTags,
  bulkUpdateContactFields,
  resolveTargetContactIds,
  type BulkTargetSpec,
} from '@/lib/contacts/bulk-update';
import type {
  BulkContactStandardFields,
  BulkFieldUpdateMode,
  DeliverabilityStatus,
} from '@/types';

const VALID_ACTIONS = new Set(['update_fields', 'manage_tags', 'delete']);
const VALID_MODES = new Set<BulkFieldUpdateMode>(['overwrite', 'fill_empty']);
const VALID_DELIVERABILITY = new Set<DeliverabilityStatus>([
  'valid',
  'undeliverable',
  'ecosystem_throttled',
]);

interface BulkRequestBody {
  action?: unknown;
  target?: unknown;
  mode?: unknown;
  standardFields?: unknown;
  customFields?: unknown;
  addTagIds?: unknown;
  removeTagIds?: unknown;
}

function parseTargetSpec(raw: unknown): BulkTargetSpec | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;

  if (obj.mode === 'ids') {
    if (!Array.isArray(obj.ids) || obj.ids.length === 0) return null;
    const ids = obj.ids.filter((v): v is string => typeof v === 'string');
    if (ids.length === 0) return null;
    return { mode: 'ids', ids };
  }

  if (obj.mode === 'filter') {
    const filterObj =
      obj.filter && typeof obj.filter === 'object'
        ? (obj.filter as Record<string, unknown>)
        : {};
    const search =
      typeof filterObj.search === 'string' ? filterObj.search : undefined;
    const tagIds = Array.isArray(filterObj.tagIds)
      ? filterObj.tagIds.filter((v): v is string => typeof v === 'string')
      : undefined;
    const broadcastId =
      typeof filterObj.broadcastId === 'string' && filterObj.broadcastId.trim()
        ? filterObj.broadcastId.trim()
        : undefined;
    const lastMessageStatus =
      typeof filterObj.lastMessageStatus === 'string' &&
      filterObj.lastMessageStatus.trim()
        ? (filterObj.lastMessageStatus.trim() as
            | 'pending'
            | 'sent'
            | 'delivered'
            | 'read'
            | 'replied'
            | 'failed'
            | 'none')
        : undefined;
    const excludedIds = Array.isArray(obj.excludedIds)
      ? obj.excludedIds.filter((v): v is string => typeof v === 'string')
      : undefined;

    return {
      mode: 'filter',
      filter: { search, tagIds, broadcastId, lastMessageStatus },
      excludedIds,
    };
  }

  return null;
}

function parseStandardFields(
  raw: unknown
): BulkContactStandardFields | { error: string } {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'standardFields must be an object' };
  }

  const obj = raw as Record<string, unknown>;
  const out: BulkContactStandardFields = {};

  for (const key of ['name', 'email', 'company'] as const) {
    if (obj[key] !== undefined) {
      if (typeof obj[key] !== 'string') {
        return { error: `standardFields.${key} must be a string` };
      }
      out[key] = obj[key];
    }
  }

  if (obj.deliverability_status !== undefined) {
    if (
      typeof obj.deliverability_status !== 'string' ||
      !VALID_DELIVERABILITY.has(obj.deliverability_status as DeliverabilityStatus)
    ) {
      return { error: 'Invalid deliverability_status value' };
    }
    out.deliverability_status = obj.deliverability_status as DeliverabilityStatus;
  }

  return out;
}

function parseCustomFields(
  raw: unknown
): Record<string, string> | { error: string } {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'customFields must be a key-value map' };
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v !== 'string') {
      return { error: `customFields[${k}] must be a string` };
    }
    out[k] = v;
  }
  return out;
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');

    let body: BulkRequestBody;
    try {
      body = (await request.json()) as BulkRequestBody;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    if (typeof body.action !== 'string' || !VALID_ACTIONS.has(body.action)) {
      return NextResponse.json(
        { error: 'action must be update_fields, manage_tags, or delete' },
        { status: 400 }
      );
    }

    const target = parseTargetSpec(body.target);
    if (!target) {
      return NextResponse.json(
        { error: 'A valid target selection or filter is required' },
        { status: 400 }
      );
    }

    const contactIds = await resolveTargetContactIds(
      ctx.supabase,
      ctx.accountId,
      target
    );

    if (body.action === 'delete') {
      const deletedCount = await bulkDeleteContacts(
        ctx.supabase,
        ctx.accountId,
        contactIds
      );
      return NextResponse.json({
        action: 'delete',
        targetedCount: contactIds.length,
        deletedCount,
      });
    }

    if (body.action === 'manage_tags') {
      const addTagIds = Array.isArray(body.addTagIds)
        ? body.addTagIds.filter((v): v is string => typeof v === 'string')
        : [];
      const removeTagIds = Array.isArray(body.removeTagIds)
        ? body.removeTagIds.filter((v): v is string => typeof v === 'string')
        : [];

      if (addTagIds.length === 0 && removeTagIds.length === 0) {
        return NextResponse.json(
          { error: 'Provide at least one tag to add or remove' },
          { status: 400 }
        );
      }

      const result = await bulkManageContactTags(ctx.supabase, {
        accountId: ctx.accountId,
        contactIds,
        addTagIds,
        removeTagIds,
      });
      return NextResponse.json({
        action: 'manage_tags',
        targetedCount: contactIds.length,
        ...result,
      });
    }

    // action === 'update_fields'
    const mode: BulkFieldUpdateMode =
      body.mode === undefined
        ? 'overwrite'
        : VALID_MODES.has(body.mode as BulkFieldUpdateMode)
          ? (body.mode as BulkFieldUpdateMode)
          : 'overwrite';

    if (
      body.mode !== undefined &&
      !VALID_MODES.has(body.mode as BulkFieldUpdateMode)
    ) {
      return NextResponse.json(
        { error: 'mode must be overwrite or fill_empty' },
        { status: 400 }
      );
    }

    const standardFields = parseStandardFields(body.standardFields);
    if ('error' in standardFields) {
      return NextResponse.json({ error: standardFields.error }, { status: 400 });
    }

    const customFields = parseCustomFields(body.customFields);
    if ('error' in customFields) {
      return NextResponse.json({ error: customFields.error }, { status: 400 });
    }

    if (
      Object.keys(standardFields).length === 0 &&
      Object.keys(customFields).length === 0
    ) {
      return NextResponse.json(
        { error: 'Provide at least one standard field or custom field to update' },
        { status: 400 }
      );
    }

    const result = await bulkUpdateContactFields(ctx.supabase, {
      accountId: ctx.accountId,
      contactIds,
      standardFields,
      customFields,
      mode,
    });

    return NextResponse.json({
      action: 'update_fields',
      targetedCount: contactIds.length,
      ...result,
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
