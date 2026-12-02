import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  queryContactsWithMeta: vi.fn(),
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: vi.fn(() =>
    Response.json({ error: 'auth failed' }, { status: 403 })
  ),
}));

vi.mock('@/lib/contacts/list-query', async () => {
  const actual = await vi.importActual<
    typeof import('@/lib/contacts/list-query')
  >('@/lib/contacts/list-query');
  return {
    ...actual,
    queryContactsWithMeta: mocks.queryContactsWithMeta,
  };
});

import { POST } from './route';

const context = {
  supabase: { name: 'scoped-client' },
  accountId: 'acc-1',
  userId: 'user-1',
  role: 'viewer',
};

function makeReq(body: unknown) {
  return new Request('http://localhost/api/contacts/list', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  mocks.requireRole.mockReset();
  mocks.queryContactsWithMeta.mockReset();
  mocks.requireRole.mockResolvedValue(context);
});

describe('POST /api/contacts/list', () => {
  it('rejects unsupported pageSize values with 400', async () => {
    const res = await POST(makeReq({ pageSize: 75 }));
    expect(mocks.requireRole).toHaveBeenCalledWith('viewer');
    expect(res.status).toBe(400);
  });

  it('rejects invalid lastMessageStatus filters with 400', async () => {
    const res = await POST(makeReq({ lastMessageStatus: 'bounced' }));
    expect(res.status).toBe(400);
  });

  it('forwards pageSize=100, broadcastId, and lastMessageStatus to queryContactsWithMeta', async () => {
    mocks.queryContactsWithMeta.mockResolvedValue({
      contacts: [],
      totalCount: 0,
      page: 0,
      pageSize: 100,
    });

    const res = await POST(
      makeReq({
        page: 0,
        pageSize: 100,
        search: 'alice',
        tagIds: ['tag-1'],
        broadcastId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        lastMessageStatus: 'failed',
      })
    );

    expect(res.status).toBe(200);
    expect(mocks.queryContactsWithMeta).toHaveBeenCalledWith(
      context.supabase,
      {
        accountId: 'acc-1',
        page: 0,
        pageSize: 100,
        filters: {
          search: 'alice',
          tagIds: ['tag-1'],
          broadcastId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          lastMessageStatus: 'failed',
        },
      }
    );
  });
});
