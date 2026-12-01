import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveImportTagIds: vi.fn(),
  assignImportedContactTags: vi.fn(),
}));

vi.mock('@/lib/contacts/resolve-import-tags', () => ({
  resolveImportTagIds: mocks.resolveImportTagIds,
  assignImportedContactTags: mocks.assignImportedContactTags,
}));

import {
  collapseImportRowsByPhone,
  importMappedContacts,
} from './import-contacts';

const FIELD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

beforeEach(() => {
  mocks.resolveImportTagIds.mockReset();
  mocks.assignImportedContactTags.mockReset();
  mocks.resolveImportTagIds.mockResolvedValue({
    tagIdByKey: new Map([['vip', 'tag-vip']]),
    skippedNames: [],
  });
  mocks.assignImportedContactTags.mockResolvedValue(undefined);
});

describe('collapseImportRowsByPhone', () => {
  it('normalizes +91 and 91 phone variants into the same phone_normalized key', () => {
    const validFields = new Set([FIELD_ID]);
    const rows = [
      {
        phone: '+91 98765 43210',
        name: 'Alice',
        customValuesById: { [FIELD_ID]: 'Google' },
        tagsList: ['vip'],
      },
      {
        phone: '919876543210',
        email: 'alice@example.com',
        name: 'Alice Updated',
        tagsList: ['repeat'],
      },
    ];

    const fill = collapseImportRowsByPhone(
      rows,
      'fill_empty',
      new Map(),
      validFields
    );
    expect(fill.entries).toHaveLength(1);
    expect(fill.entries[0]).toMatchObject({
      phoneNormalized: '919876543210',
      name: 'Alice',
      email: 'alice@example.com',
      tagsList: ['vip', 'repeat'],
      customValues: { [FIELD_ID]: 'Google' },
    });

    const skip = collapseImportRowsByPhone(
      rows,
      'skip',
      new Map(),
      validFields
    );
    expect(skip.entries).toHaveLength(1);
    expect(skip.inFileSkippedCount).toBe(1);
    expect(skip.entries[0].email).toBeUndefined();
  });
});

describe('importMappedContacts', () => {
  it('ignores uncreatable new custom fields for non-admins without failing the import and matches existing contacts by phone_normalized', async () => {
    const updateEq2 = vi.fn().mockResolvedValue({ error: null });
    const cvUpsert = vi.fn().mockResolvedValue({ error: null });

    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'custom_fields') {
          return {
            select: () => ({
              eq: async () => ({
                data: [
                  {
                    id: FIELD_ID,
                    user_id: 'admin-1',
                    account_id: 'acc-1',
                    field_name: 'Lead Source',
                    field_type: 'text',
                    created_at: '2026-01-01T00:00:00Z',
                  },
                ],
                error: null,
              }),
            }),
          };
        }
        if (table === 'contacts') {
          return {
            select: () => ({
              eq: () => ({
                in: async () => ({
                  data: [
                    {
                      id: 'contact-existing',
                      phone: '919876543210',
                      phone_normalized: '919876543210',
                      name: null,
                      email: 'existing@example.com',
                      company: null,
                    },
                  ],
                  error: null,
                }),
              }),
            }),
            update: (patch: Record<string, unknown>) => ({
              eq: () => ({
                eq: (col: string, id: string) => {
                  expect(patch).toMatchObject({ name: 'Alice' });
                  expect(patch.email).toBeUndefined(); // preserved under fill_empty
                  expect(col).toBe('id');
                  expect(id).toBe('contact-existing');
                  return updateEq2();
                },
              }),
            }),
          };
        }
        if (table === 'contact_custom_values') {
          return {
            select: () => ({
              in: () => ({
                in: async () => ({ data: [], error: null }),
              }),
            }),
            upsert: cvUpsert,
          };
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };

    const result = await importMappedContacts(supabase as never, {
      accountId: 'acc-1',
      userId: 'agent-1',
      role: 'agent',
      duplicateMode: 'fill_empty',
      newCustomFieldNames: ['City'],
      rows: [
        {
          phone: '+91 98765 43210',
          name: 'Alice',
          email: 'new@example.com',
          customValuesById: { [FIELD_ID]: 'Referral' },
          newCustomValuesByName: { City: 'Pune' },
          tagsList: ['vip'],
        },
      ],
    });

    expect(result).toEqual({
      importedCount: 0,
      updatedCount: 1,
      skippedCount: 0,
      invalidCount: 0,
      createdCustomFields: [],
      ignoredNewCustomFields: ['City'],
    });
    expect(updateEq2).toHaveBeenCalledTimes(1);
    expect(cvUpsert).toHaveBeenCalledWith(
      [
        {
          contact_id: 'contact-existing',
          custom_field_id: FIELD_ID,
          value: 'Referral',
        },
      ],
      { onConflict: 'contact_id,custom_field_id' }
    );
    expect(mocks.assignImportedContactTags).toHaveBeenCalledTimes(1);
  });
});
