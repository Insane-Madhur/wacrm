import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  ALLOWED_PAGE_SIZES,
  normalizePageSize,
  queryContactsWithMeta,
  VALID_LAST_MESSAGE_STATUS_FILTERS,
} from '@/lib/contacts/list-query';
import type { LastMessageStatusFilter } from '@/types';

interface ListContactsRequestBody {
  page?: unknown;
  pageSize?: unknown;
  search?: unknown;
  tagIds?: unknown;
  broadcastId?: unknown;
  lastMessageStatus?: unknown;
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('viewer');

    let body: ListContactsRequestBody = {};
    try {
      body = (await request.json()) as ListContactsRequestBody;
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const page =
      typeof body.page === 'number' && Number.isFinite(body.page)
        ? Math.max(0, Math.floor(body.page))
        : 0;

    if (
      body.pageSize !== undefined &&
      (typeof body.pageSize !== 'number' || !ALLOWED_PAGE_SIZES.has(body.pageSize))
    ) {
      return NextResponse.json(
        { error: 'pageSize must be 25, 50, or 100' },
        { status: 400 }
      );
    }

    const pageSize = normalizePageSize(
      typeof body.pageSize === 'number' ? body.pageSize : undefined
    );

    const search = typeof body.search === 'string' ? body.search : undefined;
    const tagIds = Array.isArray(body.tagIds)
      ? body.tagIds.filter((v): v is string => typeof v === 'string')
      : undefined;
    const broadcastId =
      typeof body.broadcastId === 'string' && body.broadcastId.trim().length > 0
        ? body.broadcastId.trim()
        : undefined;

    let lastMessageStatus: LastMessageStatusFilter | undefined;
    if (
      typeof body.lastMessageStatus === 'string' &&
      body.lastMessageStatus.trim().length > 0
    ) {
      const candidate = body.lastMessageStatus.trim() as LastMessageStatusFilter;
      if (!VALID_LAST_MESSAGE_STATUS_FILTERS.has(candidate)) {
        return NextResponse.json(
          { error: 'Invalid lastMessageStatus filter' },
          { status: 400 }
        );
      }
      lastMessageStatus = candidate;
    }

    const result = await queryContactsWithMeta(ctx.supabase, {
      accountId: ctx.accountId,
      page,
      pageSize,
      filters: {
        search,
        tagIds,
        broadcastId,
        lastMessageStatus,
      },
    });

    return NextResponse.json(result);
  } catch (err) {
    return toErrorResponse(err);
  }
}
