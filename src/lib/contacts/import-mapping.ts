import type {
  CustomField,
  ImportColumnTarget,
  ImportStandardField,
} from '@/types';

export interface ParsedCsvTable {
  headers: string[];
  rows: string[][];
}

export interface MappedImportRow {
  rowNumber: number;
  phone: string;
  name?: string;
  email?: string;
  company?: string;
  tagsList: string[];
  customValuesById: Record<string, string>;
  newCustomValuesByName: Record<string, string>;
}

const STANDARD_FIELD_ALIASES: Record<ImportStandardField, readonly string[]> = {
  phone: [
    'phone',
    'phone number',
    'phonenumber',
    'mobile',
    'mobile number',
    'mobilenumber',
    'whatsapp',
    'whatsapp number',
    'whatsappnumber',
    'tel',
    'telephone',
    'contact number',
    'contactnumber',
  ],
  name: ['name', 'full name', 'fullname', 'contact name', 'contactname'],
  email: ['email', 'email address', 'emailaddress', 'e mail', 'mail'],
  company: [
    'company',
    'company name',
    'companyname',
    'organization',
    'organisation',
    'business',
    'org',
  ],
  tags: ['tags', 'tag', 'labels', 'label'],
};

/**
 * Normalizes a header or custom field name for case-insensitive,
 * separator-agnostic matching.
 */
export function normalizeColumnKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Splits a tag cell on commas or semicolons into trimmed non-empty tag names.
 */
export function splitImportTags(cell: string): string[] {
  return cell
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * RFC-4180 compliant CSV parser that strips a leading UTF-8 BOM, supports
 * quoted cells (including embedded commas, escaped quotes, and newlines),
 * and returns the header row separately from data rows.
 */
export function parseCsvTable(text: string): ParsedCsvTable {
  const cleaned = text
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  if (!cleaned.trim()) {
    return { headers: [], rows: [] };
  }

  const parsedRows: string[][] = [];
  let currentRow: string[] = [];
  let currentCell = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          currentCell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        currentCell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      currentRow.push(currentCell);
      currentCell = '';
    } else if (ch === '\n') {
      currentRow.push(currentCell);
      parsedRows.push(currentRow);
      currentRow = [];
      currentCell = '';
    } else {
      currentCell += ch;
    }
  }

  // Flush final cell/row if anything remains on the last line
  if (currentCell.length > 0 || currentRow.length > 0) {
    currentRow.push(currentCell);
    parsedRows.push(currentRow);
  }

  const nonEmptyRows = parsedRows.filter((row) =>
    row.some((cell) => cell.trim().length > 0)
  );
  if (nonEmptyRows.length === 0) {
    return { headers: [], rows: [] };
  }

  const rawHeaders = nonEmptyRows[0];
  const headers = rawHeaders.map((h, idx) => {
    const trimmed = h.trim();
    return trimmed.length > 0 ? trimmed : `Column ${idx + 1}`;
  });

  const rows = nonEmptyRows.slice(1).map((row) =>
    headers.map((_, idx) => (row[idx] ?? '').trim())
  );

  return { headers, rows };
}

function findMatchingStandardField(
  header: string
): ImportStandardField | null {
  const lower = header.trim().toLowerCase();
  const normalized = normalizeColumnKey(header);
  const fields: ImportStandardField[] = [
    'phone',
    'name',
    'email',
    'company',
    'tags',
  ];

  // Exact key match takes highest precedence
  for (const field of fields) {
    if (lower === field) return field;
  }

  for (const field of fields) {
    if (STANDARD_FIELD_ALIASES[field].includes(normalized)) {
      return field;
    }
  }

  return null;
}

function findMatchingCustomField(
  header: string,
  customFields: Pick<CustomField, 'id' | 'field_name'>[]
): Pick<CustomField, 'id' | 'field_name'> | null {
  const lower = header.trim().toLowerCase();
  const normalized = normalizeColumnKey(header);

  const exact = customFields.find(
    (cf) => cf.field_name.trim().toLowerCase() === lower
  );
  if (exact) return exact;

  if (!normalized) return null;
  const fuzzy = customFields.find(
    (cf) => normalizeColumnKey(cf.field_name) === normalized
  );
  return fuzzy ?? null;
}

/**
 * Auto-matches CSV headers to standard contact fields or existing workspace
 * custom fields. Each standard field (other than `tags`) and each existing
 * custom field is claimed at most once so duplicate columns remain skipped
 * until the user overrides them manually.
 */
export function autoMapImportColumns(
  headers: string[],
  customFields: Pick<CustomField, 'id' | 'field_name'>[]
): ImportColumnTarget[] {
  const usedStandard = new Set<ImportStandardField>();
  const usedCustomIds = new Set<string>();

  return headers.map((header): ImportColumnTarget => {
    const std = findMatchingStandardField(header);
    if (std && !usedStandard.has(std)) {
      if (std !== 'tags') {
        usedStandard.add(std);
      }
      return { kind: 'standard', field: std };
    }

    const cf = findMatchingCustomField(header, customFields);
    if (cf && !usedCustomIds.has(cf.id)) {
      usedCustomIds.add(cf.id);
      return { kind: 'custom_existing', customFieldId: cf.id };
    }

    return { kind: 'ignore' };
  });
}

/**
 * Applies user-confirmed column mappings to parsed CSV data rows, producing
 * structured contact objects ready for preview and import.
 */
export function applyImportColumnMappings(
  rows: string[][],
  mappings: ImportColumnTarget[]
): MappedImportRow[] {
  return rows.map((row, idx) => {
    let phone = '';
    let name: string | undefined;
    let email: string | undefined;
    let company: string | undefined;
    const tagSet = new Set<string>();
    const customValuesById: Record<string, string> = {};
    const newCustomValuesByName: Record<string, string> = {};

    mappings.forEach((target, colIdx) => {
      const value = (row[colIdx] ?? '').trim();
      if (!value || target.kind === 'ignore') return;

      if (target.kind === 'standard') {
        switch (target.field) {
          case 'phone':
            if (!phone) phone = value;
            break;
          case 'name':
            if (!name) name = value;
            break;
          case 'email':
            if (!email) email = value;
            break;
          case 'company':
            if (!company) company = value;
            break;
          case 'tags':
            for (const tag of splitImportTags(value)) {
              tagSet.add(tag);
            }
            break;
        }
        return;
      }

      if (target.kind === 'custom_existing') {
        customValuesById[target.customFieldId] = value;
        return;
      }

      if (target.kind === 'custom_new') {
        const cleanName = target.fieldName.trim();
        if (cleanName) {
          newCustomValuesByName[cleanName] = value;
        }
      }
    });

    return {
      rowNumber: idx + 1,
      phone,
      name,
      email,
      company,
      tagsList: Array.from(tagSet),
      customValuesById,
      newCustomValuesByName,
    };
  });
}
