import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  addContactTagAndDispatch: vi.fn(),
}));

vi.mock('@/lib/contacts/tag-events', () => ({
  addContactTagAndDispatch: mocks.addContactTagAndDispatch,
}));

import {
  buildStandardPatchForRow,
  bulkManageContactTags,
  bulkUpdateContactFields,
} from './bulk-update';

const CONTACT_1 = '11111111-1111-4111-8111-111111111111';
const CONTACT_2 = '22222222-2222-4222-8222-222222222222';
const FIELD_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TAG_ADD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TAG_REM = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

beforeEach(() => {
  mocks.addContactTagAndDispatch.mockReset();
  mocks.addContactTagAndDispatch.mockResolvedValue({ added: true });
});

describe('buildStandardPatchForRow', () => {
  it('only populates blank fields in fill_empty mode', () => {
    const patch = buildStandardPatchForRow(
      {
        id: CONTACT_1,
        name: 'Existing Name',
        email: '',
        company: null,
        deliverability_status: 'valid',
      },
      {
        name: 'New Name',
        email: 'alice@example.com',
        company: 'Acme',
        deliverability_status: 'undeliverable',
      },
      'fill_empty'
    );

    expect(patch).toEqual({
      email: 'alice@example.com',
      company: 'Acme',
    });
  });

  it('replaces non-empty values and clears blank text inputs in overwrite mode', () => {
    const patch = buildStandardPatchForRow(
      null,
      {
        name: 'Updated',
        email: '   ',
        deliverability_status: 'ecosystem_throttled',
      },
      'overwrite'
    );

    expect(patch).toEqual({
      name: 'Updated',
      email: null,
      deliverability_status: 'ecosystem_throttled',
    });
  });
});

describe('bulkUpdateContactFields', () => {
  it('fills only contacts missing a custom field value in fill_empty mode', async () => {
    const upsertMock = vi.fn().mockResolvedValue({ error: null });
    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'custom_fields') {
          return {
            select: () => ({
              eq: () => ({
                in: async () => ({
                  data: [{ id: FIELD_1 }],
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'contact_custom_values') {
          return {
            select: () => ({
              in: () => ({
                in: async () => ({
                  data: [
                    {
                      contact_id: CONTACT_1,
                      custom_field_id: FIELD_1,
                      value: 'Already Set',
                    },
                  ],
                  error: null,
                }),
              }),
            }),
            upsert: upsertMock,
          };
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };

    const res = await bulkUpdateContactFields(supabase as never, {
      accountId: 'acc-1',
      contactIds: [CONTACT_1, CONTACT_2],
      customFields: { [FIELD_1]: 'Website' },
      mode: 'fill_empty',
    });

    expect(upsertMock).toHaveBeenCalledTimes(1);
    expect(upsertMock).toHaveBeenCalledWith(
      [
        {
          contact_id: CONTACT_2,
          custom_field_id: FIELD_1,
          value: 'Website',
        },
      ],
      { onConflict: 'contact_id,custom_field_id' }
    );
    expect(res).toEqual({
      updatedCount: 1,
      standardFieldsUpdated: 0,
      customValuesUpserted: 1,
      customValuesCleared: 0,
    });
  });
});

describe('bulkManageContactTags', () => {
  it('removes only specified tags and adds new tags without clobbering unrelated tags', async () => {
    const deleteSelectMock = vi.fn().mockResolvedValue({
      data: [{ id: 'ct-1' }],
      error: null,
    });
    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'tags') {
          return {
            select: () => ({
              eq: () => ({
                in: async () => ({
                  data: [{ id: TAG_ADD }, { id: TAG_REM }],
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'contact_tags') {
          return {
            delete: () => ({
              in: () => ({
                in: () => ({
                  select: deleteSelectMock,
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };

    const result = await bulkManageContactTags(supabase as never, {
      accountId: 'acc-1',
      contactIds: [CONTACT_1, CONTACT_2],
      addTagIds: [TAG_ADD],
      removeTagIds: [TAG_REM],
    });

    expect(deleteSelectMock).toHaveBeenCalledTimes(1);
    expect(mocks.addContactTagAndDispatch).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      processedContacts: 2,
      tagsAdded: 2,
      tagsRemoved: 1,
    });
  });
});
