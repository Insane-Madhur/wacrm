import { describe, expect, it, vi } from 'vitest';
import {
  hydrateContactsDeliveryMeta,
  matchesLastMessageStatus,
  normalizePageSize,
  queryContactsWithMeta,
} from './list-query';

const CONTACT_1 = '11111111-1111-4111-8111-111111111111';
const CONTACT_2 = '22222222-2222-4222-8222-222222222222';
const BROADCAST_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BROADCAST_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('normalizePageSize', () => {
  it('accepts 25, 50, and 100 and falls back to 25 for unsupported sizes', () => {
    expect(normalizePageSize(25)).toBe(25);
    expect(normalizePageSize(50)).toBe(50);
    expect(normalizePageSize(100)).toBe(100);
    expect(normalizePageSize(200)).toBe(25);
    expect(normalizePageSize(undefined)).toBe(25);
  });
});

describe('matchesLastMessageStatus', () => {
  it('handles none, pending/sending normalization, and exact status matching', () => {
    expect(matchesLastMessageStatus(undefined, 'none')).toBe(true);
    expect(
      matchesLastMessageStatus(
        {
          lastBroadcast: null,
          lastMessage: {
            source: 'message',
            status: 'sending',
            sentAt: '2026-12-01T10:00:00Z',
            errorCode: null,
            errorMessage: null,
          },
        },
        'pending'
      )
    ).toBe(true);
    expect(
      matchesLastMessageStatus(
        {
          lastBroadcast: null,
          lastMessage: {
            source: 'broadcast',
            status: 'failed',
            sentAt: '2026-12-01T10:00:00Z',
            errorCode: 131026,
            errorMessage: 'Message undeliverable',
          },
        },
        'failed'
      )
    ).toBe(true);
  });
});

describe('hydrateContactsDeliveryMeta', () => {
  it('picks newest broadcast for lastBroadcast and newer direct outbound message for lastMessage', async () => {
    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'broadcast_recipients') {
          return {
            select: () => ({
              in: () => ({
                order: () => ({
                  range: async () => ({
                    data: [
                      {
                        contact_id: CONTACT_1,
                        broadcast_id: BROADCAST_2,
                        status: 'delivered',
                        sent_at: '2026-12-02T10:00:00Z',
                        created_at: '2026-12-02T09:59:00Z',
                        error_code: null,
                        error_message: null,
                        broadcasts: {
                          id: BROADCAST_2,
                          name: 'December Promo',
                          template_name: 'dec_promo',
                        },
                      },
                      {
                        contact_id: CONTACT_1,
                        broadcast_id: BROADCAST_1,
                        status: 'failed',
                        sent_at: null,
                        created_at: '2026-12-01T09:00:00Z',
                        error_code: 131026,
                        error_message: 'Undeliverable',
                        broadcasts: {
                          id: BROADCAST_1,
                          name: 'November Promo',
                          template_name: 'nov_promo',
                        },
                      },
                      {
                        contact_id: CONTACT_2,
                        broadcast_id: BROADCAST_1,
                        status: 'failed',
                        sent_at: null,
                        created_at: '2026-12-01T09:00:00Z',
                        error_code: 130429,
                        error_message: 'Rate limit',
                        broadcasts: {
                          id: BROADCAST_1,
                          name: 'November Promo',
                          template_name: 'nov_promo',
                        },
                      },
                    ],
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'conversations') {
          return {
            select: () => ({
              eq: () => ({
                in: async () => ({
                  data: [{ id: 'conv-1', contact_id: CONTACT_1 }],
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'messages') {
          return {
            select: () => ({
              in: () => ({
                in: () => ({
                  order: () => ({
                    range: async () => ({
                      data: [
                        {
                          conversation_id: 'conv-1',
                          status: 'read',
                          created_at: '2026-12-02T12:00:00Z',
                          error_code: null,
                          error_title: null,
                          error_details: null,
                        },
                      ],
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };

    const meta = await hydrateContactsDeliveryMeta(supabase as never, 'acc-1', [
      CONTACT_1,
      CONTACT_2,
    ]);

    expect(meta.get(CONTACT_1)).toEqual({
      lastBroadcast: {
        broadcastId: BROADCAST_2,
        broadcastName: 'December Promo',
        templateName: 'dec_promo',
        status: 'delivered',
        sentAt: '2026-12-02T10:00:00Z',
        createdAt: '2026-12-02T09:59:00Z',
        errorCode: null,
        errorMessage: null,
      },
      lastMessage: {
        source: 'message',
        status: 'read',
        sentAt: '2026-12-02T12:00:00Z',
        errorCode: null,
        errorMessage: null,
      },
    });

    expect(meta.get(CONTACT_2)).toEqual({
      lastBroadcast: {
        broadcastId: BROADCAST_1,
        broadcastName: 'November Promo',
        templateName: 'nov_promo',
        status: 'failed',
        sentAt: null,
        createdAt: '2026-12-01T09:00:00Z',
        errorCode: 130429,
        errorMessage: 'Rate limit',
      },
      lastMessage: {
        source: 'broadcast',
        status: 'failed',
        sentAt: '2026-12-01T09:00:00Z',
        errorCode: 130429,
        errorMessage: 'Rate limit',
      },
    });
  });
});

describe('queryContactsWithMeta combined filters', () => {
  it('filters contacts by broadcastId and lastMessageStatus together and supports 100 pageSize', async () => {
    const supabase = {
      from: vi.fn((table: string) => {
        if (table === 'broadcasts') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { id: BROADCAST_1 },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'broadcast_recipients') {
          return {
            select: (cols: string) => {
              if (cols === 'contact_id') {
                return {
                  eq: () => ({
                    not: () => ({
                      order: () => ({
                        range: async () => ({
                          data: [
                            { contact_id: CONTACT_1 },
                            { contact_id: CONTACT_2 },
                          ],
                          error: null,
                        }),
                      }),
                    }),
                  }),
                };
              }
              return {
                in: () => ({
                  order: () => ({
                    range: async () => ({
                      data: [
                        {
                          contact_id: CONTACT_1,
                          broadcast_id: BROADCAST_1,
                          status: 'delivered',
                          sent_at: '2026-12-01T10:00:00Z',
                          created_at: '2026-12-01T09:59:00Z',
                          error_code: null,
                          error_message: null,
                          broadcasts: {
                            id: BROADCAST_1,
                            name: 'Promo 1',
                            template_name: 'promo_1',
                          },
                        },
                        {
                          contact_id: CONTACT_2,
                          broadcast_id: BROADCAST_1,
                          status: 'failed',
                          sent_at: null,
                          created_at: '2026-12-01T09:59:00Z',
                          error_code: 131026,
                          error_message: 'Undeliverable',
                          broadcasts: {
                            id: BROADCAST_1,
                            name: 'Promo 1',
                            template_name: 'promo_1',
                          },
                        },
                      ],
                      error: null,
                    }),
                  }),
                }),
              };
            },
          };
        }
        if (table === 'contacts') {
          return {
            select: () => ({
              eq: () => ({
                in: async () => ({
                  data: [
                    {
                      id: CONTACT_1,
                      user_id: 'u1',
                      account_id: 'acc-1',
                      phone: '+919900000001',
                      name: 'Alice',
                      created_at: '2026-12-01T08:00:00Z',
                      updated_at: '2026-12-01T08:00:00Z',
                    },
                    {
                      id: CONTACT_2,
                      user_id: 'u1',
                      account_id: 'acc-1',
                      phone: '+919900000002',
                      name: 'Bob',
                      created_at: '2026-12-01T07:00:00Z',
                      updated_at: '2026-12-01T07:00:00Z',
                    },
                  ],
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === 'conversations') {
          return {
            select: () => ({
              eq: () => ({
                in: async () => ({ data: [], error: null }),
              }),
            }),
          };
        }
        if (table === 'tags') {
          return {
            select: () => ({
              eq: async () => ({ data: [], error: null }),
            }),
          };
        }
        if (table === 'contact_tags') {
          return {
            select: () => ({
              in: async () => ({ data: [], error: null }),
            }),
          };
        }
        throw new Error(`Unexpected table ${table}`);
      }),
    };

    const result = await queryContactsWithMeta(supabase as never, {
      accountId: 'acc-1',
      page: 0,
      pageSize: 100,
      filters: {
        broadcastId: BROADCAST_1,
        lastMessageStatus: 'failed',
      },
    });

    expect(result.pageSize).toBe(100);
    expect(result.totalCount).toBe(1);
    expect(result.contacts).toHaveLength(1);
    expect(result.contacts[0].id).toBe(CONTACT_2);
    expect(result.contacts[0].lastBroadcast?.broadcastName).toBe('Promo 1');
    expect(result.contacts[0].lastMessage?.status).toBe('failed');
  });
});
