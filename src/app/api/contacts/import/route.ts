import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  importMappedContacts,
  type ImportContactInputRow,
} from '@/lib/contacts/import-contacts';
import type { ImportDuplicateMode } from '@/types';

const VALID_DUPLICATE_MODES = new Set<ImportDuplicateMode>([
  'skip',
  'fill_empty',
  'overwrite',
]);

interface ImportRequestBody {
  rows?: unknown;
  duplicateMode?: unknown;
  newCustomFieldNames?: unknown;
}

function parseStringMap(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim().length > 0) {
      out[k] = v;
    }
  }
  return out;
}

function parseImportRows(raw: unknown): ImportContactInputRow[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;

  const out: ImportContactInputRow[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return null;
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.phone !== 'string') {
      return null;
    }

    const tagsList = Array.isArray(obj.tagsList)
      ? obj.tagsList.filter((t): t is string => typeof t === 'string')
      : undefined;

    out.push({
      phone: obj.phone,
      name: typeof obj.name === 'string' ? obj.name : undefined,
      email: typeof obj.email === 'string' ? obj.email : undefined,
      company: typeof obj.company === 'string' ? obj.company : undefined,
      tagsList,
      customValuesById: parseStringMap(obj.customValuesById),
      newCustomValuesByName: parseStringMap(obj.newCustomValuesByName),
    });
  }
  return out;
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent');

    let body: ImportRequestBody;
    try {
      body = (await request.json()) as ImportRequestBody;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const rows = parseImportRows(body.rows);
    if (!rows) {
      return NextResponse.json(
        { error: 'rows must be a non-empty array of mapped contact rows' },
        { status: 400 }
      );
    }

    const duplicateMode: ImportDuplicateMode =
      body.duplicateMode === undefined
        ? 'skip'
        : typeof body.duplicateMode === 'string' &&
            VALID_DUPLICATE_MODES.has(body.duplicateMode as ImportDuplicateMode)
          ? (body.duplicateMode as ImportDuplicateMode)
          : 'skip';

    if (
      body.duplicateMode !== undefined &&
      (typeof body.duplicateMode !== 'string' ||
        !VALID_DUPLICATE_MODES.has(body.duplicateMode as ImportDuplicateMode))
    ) {
      return NextResponse.json(
        { error: 'duplicateMode must be skip, fill_empty, or overwrite' },
        { status: 400 }
      );
    }

    const newCustomFieldNames = Array.isArray(body.newCustomFieldNames)
      ? body.newCustomFieldNames.filter(
          (v): v is string => typeof v === 'string' && v.trim().length > 0
        )
      : undefined;

    const result = await importMappedContacts(ctx.supabase, {
      accountId: ctx.accountId,
      userId: ctx.userId,
      role: ctx.role,
      rows,
      duplicateMode,
      newCustomFieldNames,
    });

    return NextResponse.json(result);
  } catch (err) {
    return toErrorResponse(err);
  }
}
