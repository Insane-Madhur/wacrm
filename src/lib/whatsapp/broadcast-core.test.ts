import { describe, it, expect, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createBroadcast,
  finalizeBroadcastStatus,
  BroadcastError,
} from './broadcast-core';

// Contact resolution and token decryption are exercised elsewhere — stub
// them so these tests focus on the persistence boundary.
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'plain-access-token',
}));
vi.mock('@/lib/api/v1/contacts', () => ({
  findOrCreateContact: vi.fn(async () => ({ id: 'c1' })),
}));

// These assertions all fire in the pure validation prologue, before
// any Supabase call — a bare stub is enough.
const db = {} as SupabaseClient;

describe('createBroadcast validation', () => {
  it('rejects a missing template_name', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: '',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
  });

  it('rejects an empty recipient list', async () => {
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [],
      })
    ).rejects.toBeInstanceOf(BroadcastError);
  });

  it('rejects more than 1000 recipients', async () => {
    const recipients = Array.from({ length: 1001 }, () => ({
      to: '+14155550123',
    }));
    await expect(
      createBroadcast(db, 'acc', 'user', { templateName: 'promo', recipients })
    ).rejects.toMatchObject({ status: 400 });
  });
});

// Build a Supabase-shaped mock that gets createBroadcast past its config +
// template lookups and into persistence. `rpcResult` is what the atomic
// create_broadcast_with_recipients RPC returns.
function makeDb(rpcResult: { data: unknown; error: unknown }) {
  const calls = {
    rpc: [] as { name: string; args: unknown }[],
    // Incremented if the OLD non-atomic path (a direct broadcasts /
    // broadcast_recipients insert) is ever reached — it must not be.
    usedDirectInsert: 0,
  };
  const database = {
    from(table: string) {
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: () => ({
              single: () =>
                Promise.resolve({
                  data: { phone_number_id: 'pn-1', access_token: 'enc' },
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'message_templates') {
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: () => chain,
          maybeSingle: () => Promise.resolve({ data: null, error: null }),
        };
        return chain;
      }
      if (table === 'broadcasts' || table === 'broadcast_recipients') {
        calls.usedDirectInsert++;
        return {
          insert: () => ({
            select: () => ({
              single: () =>
                Promise.resolve({ data: { id: 'orphan' }, error: null }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table: ${table}`);
    },
    rpc(name: string, args: unknown) {
      calls.rpc.push({ name, args });
      return Promise.resolve(rpcResult);
    },
  } as unknown as SupabaseClient;
  return { db: database, calls };
}

describe('createBroadcast recipient validation (#586)', () => {
  it('counts a recipient without a leading + as rejected instead of sending it abroad', async () => {
    const { db } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '4155551212' }, // US national → Meta would read +41 (Switzerland)
        { to: '14155550123' }, // country code but no + — indistinguishable
        { to: '+14155550123' },
      ],
    });

    expect(plan.rejected).toBe(2);
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: [] },
    ]);
  });

  it('counts recipients that resolve to an already-listed contact as duplicates', async () => {
    const { db } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [
        { to: '+14155550123', params: ['first'] },
        { to: '+1 415 555 0123', params: ['second'] },
        { to: 'invalid' },
      ],
    });

    expect(plan.rejected).toBe(1);
    expect(plan.duplicates).toBe(1);
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: ['first'] },
    ]);
  });

  it('fails the whole request when no recipient carries a country code', async () => {
    const { db, calls } = makeDb({ data: [], error: null });
    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '4155551212' }],
      })
    ).rejects.toMatchObject({ code: 'bad_request', status: 400 });
    expect(calls.rpc).toHaveLength(0);
  });
});

describe('createBroadcast atomicity (#370)', () => {
  it('creates parent + recipients through the atomic RPC, never a bare parent insert', async () => {
    const { db, calls } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    const plan = await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123' }],
    });

    expect(calls.rpc).toHaveLength(1);
    expect(calls.rpc[0].name).toBe('create_broadcast_with_recipients');
    expect(calls.usedDirectInsert).toBe(0);
    expect(plan.broadcastId).toBe('b-1');
    expect(plan.planned).toEqual([
      { recipientRowId: 'r-1', phone: '14155550123', params: [] },
    ]);
  });

  it('sends one params array per contact, even for a single-variable template', async () => {
    const { db, calls } = makeDb({
      data: [{ broadcast_id: 'b-1', recipient_id: 'r-1', contact_id: 'c1' }],
      error: null,
    });

    await createBroadcast(db, 'acc', 'user', {
      templateName: 'promo',
      recipients: [{ to: '+14155550123', params: ['Ann'] }],
    });

    const args = calls.rpc[0].args as {
      p_contact_ids: string[];
      p_template_params: unknown;
    };
    expect(args.p_contact_ids).toEqual(['c1']);
    expect(args.p_template_params).toEqual([['Ann']]);
  });

  it('throws and leaves no orphaned parent when the atomic create fails', async () => {
    const { db, calls } = makeDb({
      data: null,
      error: { message: 'recipient insert failed' },
    });

    await expect(
      createBroadcast(db, 'acc', 'user', {
        templateName: 'promo',
        recipients: [{ to: '+14155550123' }],
      })
    ).rejects.toBeInstanceOf(BroadcastError);

    // The RPC was the only persistence attempt; because it runs both
    // inserts in a single transaction, its failure rolls the parent back —
    // there is no separate parent insert that could survive as an orphan.
    expect(calls.rpc).toHaveLength(1);
    expect(calls.usedDirectInsert).toBe(0);
  });
});

// ============================================================
// Terminal status (#472). Derived from the recipient rows, not from a
// counter local to one delivery pass — a resume only sends the
// leftovers, so "nothing sent this pass" must not condemn a campaign
// that already delivered hundreds.
// ============================================================

function statusDb(
  counts: Record<string, number>,
  total: number,
  writes: { update?: Record<string, unknown> },
) {
  return {
    from(table: string) {
      let status: string | null = null;
      const b: Record<string, unknown> = {
        select: () => b,
        eq: (col: string, val: unknown) => {
          if (col === 'status') status = val as string;
          return b;
        },
        update: (row: Record<string, unknown>) => {
          if (table === 'broadcasts') writes.update = row;
          return b;
        },
        then: (resolve: (r: { count: number; error: null }) => unknown) =>
          resolve({
            count: status === null ? total : (counts[status] ?? 0),
            error: null,
          }),
      };
      return b;
    },
  } as unknown as SupabaseClient;
}

describe('finalizeBroadcastStatus', () => {
  it('leaves a capped pass in "sending" while recipients are still pending', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(statusDb({ pending: 25 }, 1025, writes), 'b-1');
    // No write at all — the UI keeps offering Resume.
    expect(writes.update).toBeUndefined();
  });

  it('marks a fully-failed broadcast failed', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 10 }, 10, writes),
      'b-1',
    );
    expect(writes.update?.status).toBe('failed');
  });

  it('marks a partially-failed broadcast sent', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 3 }, 10, writes),
      'b-1',
    );
    // 7 people got the message; failed_count carries the other 3.
    expect(writes.update?.status).toBe('sent');
  });

  it('does not condemn a campaign whose resume pass sent nothing new', async () => {
    const writes: { update?: Record<string, unknown> } = {};
    // 800 delivered on the original pass, the 200-recipient resume all
    // failed. Pre-fix this wrote 'failed' off a pass-local counter.
    await finalizeBroadcastStatus(
      statusDb({ pending: 0, failed: 200 }, 1000, writes),
      'b-1',
    );
    expect(writes.update?.status).toBe('sent');
  });
});

import { deliverBroadcast, sendTemplateWithRetry } from './broadcast-core';
import { MetaApiError } from './meta-api';

describe('sendTemplateWithRetry & deliverBroadcast', () => {
  it('retries 130429 / HTTP 429 with backoff and succeeds once Meta accepts', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls++;
        if (calls < 3) {
          return new Response(
            JSON.stringify({
              error: { code: 130429, message: 'Throughput limit hit' },
            }),
            { status: 429 },
          );
        }
        return new Response(
          JSON.stringify({ messages: [{ id: 'wamid.RETRY_OK' }] }),
          { status: 200 },
        );
      }),
    );

    try {
      const res = await sendTemplateWithRetry(
        {
          phoneNumberId: 'pn-1',
          accessToken: 'tok',
          to: '15551234567',
          templateName: 'promo',
          language: 'en_US',
        },
        {
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );

      expect(res.ok).toBe(true);
      expect(res.messageId).toBe('wamid.RETRY_OK');
      expect(calls).toBe(3);
      expect(sleeps).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does NOT retry permanent errors (131026, 131049, 130472)', async () => {
    for (const code of [131026, 131049, 130472]) {
      let calls = 0;
      const sleeps: number[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
          calls++;
          return new Response(
            JSON.stringify({
              error: { code, message: `Permanent error ${code}` },
            }),
            { status: 400 },
          );
        }),
      );

      try {
        const res = await sendTemplateWithRetry(
          {
            phoneNumberId: 'pn-1',
            accessToken: 'tok',
            to: '15551234567',
            templateName: 'promo',
          },
          {
            sleep: async (ms) => {
              sleeps.push(ms);
            },
          },
        );

        expect(res.ok).toBe(false);
        expect(res.messageId).toBeNull();
        expect(res.errorCode).toBe(code);
        expect(calls).toBe(1);
        expect(sleeps).toHaveLength(0);
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it('paces batches and marks sent only when wamid is returned, otherwise failed with error_code', async () => {
    const recipientUpdates: { id: string; patch: Record<string, unknown> }[] = [];
    const sleeps: number[] = [];
    let fakeNow = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { to: string };
        if (body.to === '15550000002') {
          return new Response(
            JSON.stringify({
              error: { code: 131026, message: 'Message Undeliverable' },
            }),
            { status: 400 },
          );
        }
        return new Response(
          JSON.stringify({ messages: [{ id: `wamid.${body.to}` }] }),
          { status: 200 },
        );
      }),
    );

    const mockDb = {
      from(table: string) {
        let targetId = '';
        let statusQuery: string | null = null;
        const b: Record<string, unknown> = {
          update: (patch: Record<string, unknown>) => ({
            eq: (_col: string, val: string) => {
              if (table === 'broadcast_recipients') {
                targetId = val;
                recipientUpdates.push({ id: targetId, patch });
              }
              return Promise.resolve({ error: null });
            },
          }),
          select: () => b,
          eq: (col: string, val: unknown) => {
            if (col === 'status') statusQuery = val as string;
            return b;
          },
          then: (resolve: (r: { count: number; error: null }) => unknown) =>
            resolve({
              count: statusQuery === 'pending' ? 0 : statusQuery === 'failed' ? 1 : 3,
              error: null,
            }),
        };
        return b;
      },
    } as unknown as SupabaseClient;

    try {
      await deliverBroadcast(
        mockDb,
        {
          broadcastId: 'bc-1',
          templateName: 'promo',
          templateLanguage: 'en_US',
          phoneNumberId: 'pn-1',
          accessToken: 'tok',
          templateRow: null,
          rejected: 0,
          planned: [
            { recipientRowId: 'r1', phone: '15550000001', params: [] },
            { recipientRowId: 'r2', phone: '15550000002', params: [] },
            { recipientRowId: 'r3', phone: '15550000003', params: [] },
          ],
        },
        {
          queue: {
            batchSize: 2,
            batchIntervalMs: 1000,
            now: () => fakeNow,
            sleep: async (ms) => {
              sleeps.push(ms);
              fakeNow += ms;
            },
          },
        },
      );

      expect(sleeps).toEqual([1000]);
      const byId = new Map(recipientUpdates.map((u) => [u.id, u.patch]));
      expect(byId.get('r1')).toMatchObject({
        status: 'sent',
        whatsapp_message_id: 'wamid.15550000001',
        error_code: null,
      });
      expect(byId.get('r2')).toMatchObject({
        status: 'failed',
        whatsapp_message_id: null,
        error_code: 131026,
      });
      expect(byId.get('r3')).toMatchObject({
        status: 'sent',
        whatsapp_message_id: 'wamid.15550000003',
      });
      // Ensure MetaApiError import stays referenced cleanly
      expect(MetaApiError).toBeDefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
