import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  resolveTargetContactIds: vi.fn(),
  bulkUpdateContactFields: vi.fn(),
  bulkManageContactTags: vi.fn(),
  bulkDeleteContacts: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));

vi.mock('@/lib/contacts/bulk-update', () => ({
  resolveTargetContactIds: mocks.resolveTargetContactIds,
  bulkUpdateContactFields: mocks.bulkUpdateContactFields,
  bulkManageContactTags: mocks.bulkManageContactTags,
  bulkDeleteContacts: mocks.bulkDeleteContacts,
}));

import { POST } from './route';

const context = {
  supabase: { name: 'scoped-client' },
  accountId: 'acc-1',
  userId: 'user-1',
  role: 'agent',
};

function makeReq(body: unknown) {
  return new Request('http://localhost/api/contacts/bulk', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  mocks.requireRole.mockReset();
  mocks.resolveTargetContactIds.mockReset();
  mocks.bulkUpdateContactFields.mockReset();
  mocks.bulkManageContactTags.mockReset();
  mocks.bulkDeleteContacts.mockReset();

  mocks.requireRole.mockResolvedValue(context);
  mocks.resolveTargetContactIds.mockResolvedValue([
    '11111111-1111-4111-8111-111111111111',
  ]);
});

describe('POST /api/contacts/bulk', () => {
  it('requires agent role and validates deliverability_status values', async () => {
    const res = await POST(
      makeReq({
        action: 'update_fields',
        target: { mode: 'ids', ids: ['11111111-1111-4111-8111-111111111111'] },
        standardFields: { deliverability_status: 'bogus' },
      })
    );

    expect(mocks.requireRole).toHaveBeenCalledWith('agent');
    expect(res.status).toBe(400);
  });

  it('dispatches bulk update_fields with fill_empty mode cleanly', async () => {
    mocks.bulkUpdateContactFields.mockResolvedValue({
      updatedCount: 1,
      standardFieldsUpdated: 1,
      customValuesUpserted: 0,
      customValuesCleared: 0,
    });

    const res = await POST(
      makeReq({
        action: 'update_fields',
        target: {
          mode: 'filter',
          filter: { search: 'acme' },
          excludedIds: ['22222222-2222-4222-8222-222222222222'],
        },
        mode: 'fill_empty',
        standardFields: { company: 'Acme Corp' },
      })
    );

    expect(res.status).toBe(200);
    expect(mocks.bulkUpdateContactFields).toHaveBeenCalledWith(
      context.supabase,
      {
        accountId: 'acc-1',
        contactIds: ['11111111-1111-4111-8111-111111111111'],
        standardFields: { company: 'Acme Corp' },
        customFields: {},
        mode: 'fill_empty',
      }
    );
  });

  it('dispatches bulk manage_tags cleanly', async () => {
    mocks.bulkManageContactTags.mockResolvedValue({
      processedContacts: 1,
      tagsAdded: 1,
      tagsRemoved: 0,
    });

    const res = await POST(
      makeReq({
        action: 'manage_tags',
        target: { mode: 'ids', ids: ['11111111-1111-4111-8111-111111111111'] },
        addTagIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
      })
    );

    expect(res.status).toBe(200);
    expect(mocks.bulkManageContactTags).toHaveBeenCalled();
  });
});
