/**
 * Retry policy for one batch of a broadcast fan-out.
 *
 * Deliberately narrow: a batch is retried ONLY on 429. That is the one
 * status where the route is known to have rejected the request before
 * calling Meta — `checkRateLimit` runs before any send — so replaying
 * the batch cannot double-message a customer. A 500, a timeout, or a
 * dropped connection may all have sent some or all of the batch
 * already; those recipients are recorded as failed for the operator to
 * review rather than silently messaged twice.
 */

/** Attempts per batch, including the first. */
export const BATCH_SEND_ATTEMPTS = 4;

/** Fallback wait when a 429 arrives without a usable Retry-After. */
const DEFAULT_RETRY_MS = 5_000;

/** Never sleep longer than this on one retry, whatever the header says. */
const MAX_RETRY_MS = 120_000;

/**
 * How long to wait before replaying a batch, or null if it must not be
 * replayed.
 *
 * @param status HTTP status of the failed attempt.
 * @param retryAfter Raw `Retry-After` header, if the response had one.
 */
export function batchRetryDelayMs(
  status: number,
  retryAfter: string | null,
): number | null {
  if (status !== 429) return null;

  const seconds = Number(retryAfter);
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_RETRY_MS;
  return Math.min(seconds * 1_000, MAX_RETRY_MS);
}

// ============================================================
// Meta Cloud API rate-limit backoff, paced queue & failure triage
// ============================================================

export const META_SEND_BATCH_SIZE = 12;
export const META_SEND_BATCH_INTERVAL_MS = 1_000;
export const META_RATE_LIMIT_MAX_ATTEMPTS = 4;
export const META_RATE_LIMIT_BASE_DELAY_MS = 1_500;
export const META_RATE_LIMIT_MAX_DELAY_MS = 30_000;

/** Meta Cloud API rate-limit / throughput error codes (retryable with backoff). */
export const META_RATE_LIMIT_ERROR_CODES = new Set<number>([
  4, 17, 32, 613, 80007, 130429, 131048, 131056,
]);

/**
 * Permanent or policy failures that must NEVER be retried automatically
 * or re-queued via "Retry Failed (Retryable Only)":
 *   - 131026: Message Undeliverable (not on WhatsApp / incompatible)
 *   - 131049: Ecosystem engagement / per-user marketing limit
 *   - 130472: User's number is part of an experiment
 */
export const META_PERMANENT_ERROR_CODES = new Set<number>([
  131026, 131049, 130472,
]);

export type BroadcastFailureCategory =
  | 'rate_limit'
  | 'undeliverable'
  | 'ecosystem_health'
  | 'experiment'
  | 'other';

export interface ExtractedMetaError {
  code: number | null;
  title: string | null;
  details: string | null;
  message: string;
  httpStatus: number | null;
}

export function parseMetaErrorCodeFromMessage(
  message: string | null | undefined,
): number | null {
  if (!message) return null;
  const bracketed = /\[(\d{3,7})\]|\(#(\d{3,7})\)/.exec(message);
  if (bracketed) {
    const num = Number(bracketed[1] ?? bracketed[2]);
    return Number.isFinite(num) ? num : null;
  }
  const known = /\b(130429|131026|131049|130472|131030|131048|131056)\b/.exec(
    message,
  );
  if (known) {
    const num = Number(known[1]);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

export function extractMetaErrorInfo(err: unknown): ExtractedMetaError {
  if (typeof err === 'object' && err !== null) {
    const obj = err as {
      message?: unknown;
      code?: unknown;
      title?: unknown;
      details?: unknown;
      httpStatus?: unknown;
    };
    const message =
      typeof obj.message === 'string' && obj.message.length > 0
        ? obj.message
        : err instanceof Error
          ? err.message
          : 'Unknown error';
    const rawCode = typeof obj.code === 'number' ? obj.code : null;
    const code = rawCode ?? parseMetaErrorCodeFromMessage(message);
    const httpStatus = typeof obj.httpStatus === 'number' ? obj.httpStatus : null;
    const details = typeof obj.details === 'string' ? obj.details : null;
    const title = typeof obj.title === 'string' ? obj.title : null;
    return { code, title, details, message, httpStatus };
  }

  const message = typeof err === 'string' && err ? err : 'Unknown error';
  return {
    code: parseMetaErrorCodeFromMessage(message),
    title: null,
    details: null,
    message,
    httpStatus: null,
  };
}

export function isPermanentMetaError(code: number | null | undefined): boolean {
  return typeof code === 'number' && META_PERMANENT_ERROR_CODES.has(code);
}

export function isRateLimitMetaError(err: unknown): boolean {
  const info = extractMetaErrorInfo(err);
  if (isPermanentMetaError(info.code)) return false;
  if (info.httpStatus === 429) return true;
  if (info.code !== null && META_RATE_LIMIT_ERROR_CODES.has(info.code)) {
    return true;
  }
  return false;
}

export function metaRateLimitBackoffMs(
  attempt: number,
  baseMs: number = META_RATE_LIMIT_BASE_DELAY_MS,
  maxMs: number = META_RATE_LIMIT_MAX_DELAY_MS,
  randomFn: () => number = Math.random,
): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const jitter = Math.round(exp * 0.2 * randomFn());
  return Math.min(maxMs, exp + jitter);
}

export interface PacedQueueOptions {
  batchSize?: number;
  batchIntervalMs?: number;
  sleep?: (ms: number) => Promise<unknown>;
  now?: () => number;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Process items in paced batches (default 12 messages per 1,000 ms) so
 * outbound broadcast fan-outs stay below Meta's per-number throughput limit.
 */
export async function runPacedBroadcastQueue<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
  options: PacedQueueOptions = {},
): Promise<R[]> {
  const batchSize = Math.max(1, options.batchSize ?? META_SEND_BATCH_SIZE);
  const batchIntervalMs = Math.max(
    0,
    options.batchIntervalMs ?? META_SEND_BATCH_INTERVAL_MS,
  );
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;

  const results: R[] = new Array(items.length);

  for (let start = 0; start < items.length; start += batchSize) {
    const batchStartedAt = now();
    const end = Math.min(start + batchSize, items.length);
    const batchPromises: Promise<void>[] = [];

    for (let idx = start; idx < end; idx++) {
      batchPromises.push(
        worker(items[idx], idx).then((res) => {
          results[idx] = res;
        }),
      );
    }

    await Promise.all(batchPromises);

    if (end < items.length && batchIntervalMs > 0) {
      const elapsed = Math.max(0, now() - batchStartedAt);
      const waitMs = batchIntervalMs - elapsed;
      if (waitMs > 0) {
        await sleep(waitMs);
      }
    }
  }

  return results;
}

export function classifyBroadcastFailure(recipient: {
  error_code?: number | null;
  error_message?: string | null;
}): BroadcastFailureCategory {
  const code =
    typeof recipient.error_code === 'number'
      ? recipient.error_code
      : parseMetaErrorCodeFromMessage(recipient.error_message);

  if (code !== null) {
    if (META_RATE_LIMIT_ERROR_CODES.has(code)) return 'rate_limit';
    if (code === 131026 || code === 131021 || code === 131030) {
      return 'undeliverable';
    }
    if (code === 131049) return 'ecosystem_health';
    if (code === 130472) return 'experiment';
  }

  const msg = (recipient.error_message ?? '').toLowerCase();
  if (msg.includes('rate limit') || msg.includes('throughput') || msg.includes('429')) {
    return 'rate_limit';
  }
  if (msg.includes('undeliverable')) return 'undeliverable';
  if (msg.includes('ecosystem')) return 'ecosystem_health';
  if (msg.includes('experiment')) return 'experiment';

  return 'other';
}

/**
 * Smart retry eligibility check:
 * Returns true ONLY for `failed` recipients that either hit a rate limit
 * (`130429` / `RATE_LIMIT_CODES`) or never received a `wamid` — strictly
 * excluding `delivered`/`read`/`replied`/`sent`/`pending` recipients and
 * permanent failures (`131026`, `131049`, `130472`).
 */
export function isRetryableFailedRecipient(recipient: {
  status: string;
  error_code?: number | null;
  error_message?: string | null;
  whatsapp_message_id?: string | null;
}): boolean {
  if (recipient.status !== 'failed') return false;

  const code =
    typeof recipient.error_code === 'number'
      ? recipient.error_code
      : parseMetaErrorCodeFromMessage(recipient.error_message);

  if (isPermanentMetaError(code)) return false;

  if (code !== null && META_RATE_LIMIT_ERROR_CODES.has(code)) return true;

  return !recipient.whatsapp_message_id;
}

