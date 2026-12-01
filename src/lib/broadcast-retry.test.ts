import { describe, expect, it } from "vitest";

import { BATCH_SEND_ATTEMPTS, batchRetryDelayMs } from "./broadcast-retry";

describe("batchRetryDelayMs", () => {
  it("waits out a 429 for the advertised Retry-After", () => {
    expect(batchRetryDelayMs(429, "12")).toBe(12_000);
  });

  it("falls back to a fixed wait when Retry-After is missing or junk", () => {
    expect(batchRetryDelayMs(429, null)).toBe(5_000);
    expect(batchRetryDelayMs(429, "soon")).toBe(5_000);
    expect(batchRetryDelayMs(429, "0")).toBe(5_000);
    expect(batchRetryDelayMs(429, "-3")).toBe(5_000);
  });

  it("clamps an absurd Retry-After", () => {
    expect(batchRetryDelayMs(429, "86400")).toBe(120_000);
  });

  it.each([400, 401, 403, 404, 422, 500, 502, 503, 504])(
    "does not replay a %i — the batch may already have reached Meta",
    (status) => {
      expect(batchRetryDelayMs(status, "1")).toBeNull();
    },
  );

  it("allows a few attempts, not an unbounded loop", () => {
    expect(BATCH_SEND_ATTEMPTS).toBeGreaterThan(1);
    expect(BATCH_SEND_ATTEMPTS).toBeLessThan(10);
  });
});

import {
  classifyBroadcastFailure,
  isPermanentMetaError,
  isRateLimitMetaError,
  isRetryableFailedRecipient,
  metaRateLimitBackoffMs,
  runPacedBroadcastQueue,
} from "./broadcast-retry";

describe("Meta rate-limit vs permanent errors", () => {
  it("flags 130429 and HTTP 429 as rate limit errors", () => {
    expect(isRateLimitMetaError({ code: 130429, message: "Throughput limit" })).toBe(true);
    expect(isRateLimitMetaError({ httpStatus: 429, message: "Too Many Requests" })).toBe(true);
    expect(isRateLimitMetaError(new Error("(#130429) Throughput limit hit"))).toBe(true);
  });

  it("never classifies permanent errors (131026, 131049, 130472) as rate limits", () => {
    for (const code of [131026, 131049, 130472]) {
      expect(isPermanentMetaError(code)).toBe(true);
      expect(isRateLimitMetaError({ code, httpStatus: 429, message: "Permanent" })).toBe(false);
    }
  });

  it("computes exponential backoff with bounded cap", () => {
    expect(metaRateLimitBackoffMs(1, 1000, 10000, () => 0)).toBe(1000);
    expect(metaRateLimitBackoffMs(2, 1000, 10000, () => 0)).toBe(2000);
    expect(metaRateLimitBackoffMs(3, 1000, 10000, () => 0)).toBe(4000);
    expect(metaRateLimitBackoffMs(10, 1000, 10000, () => 0)).toBe(10000);
  });
});

describe("runPacedBroadcastQueue", () => {
  it("batches items and sleeps between batches to respect throughput", async () => {
    const sleeps: number[] = [];
    let fakeNow = 1000;
    const processed: number[] = [];

    const results = await runPacedBroadcastQueue(
      [1, 2, 3, 4, 5],
      async (item) => {
        processed.push(item);
        return item * 10;
      },
      {
        batchSize: 2,
        batchIntervalMs: 1000,
        now: () => fakeNow,
        sleep: async (ms) => {
          sleeps.push(ms);
          fakeNow += ms;
        },
      },
    );

    expect(processed).toEqual([1, 2, 3, 4, 5]);
    expect(results).toEqual([10, 20, 30, 40, 50]);
    // 5 items with batchSize 2 -> 3 batches -> 2 inter-batch sleeps
    expect(sleeps).toEqual([1000, 1000]);
  });
});

describe("classifyBroadcastFailure & isRetryableFailedRecipient", () => {
  it("classifies Meta failure codes into breakdown categories", () => {
    expect(classifyBroadcastFailure({ error_code: 130429 })).toBe("rate_limit");
    expect(classifyBroadcastFailure({ error_code: 131026 })).toBe("undeliverable");
    expect(classifyBroadcastFailure({ error_code: 131049 })).toBe("ecosystem_health");
    expect(classifyBroadcastFailure({ error_code: 130472 })).toBe("experiment");
    expect(classifyBroadcastFailure({ error_code: null, error_message: "Timeout" })).toBe("other");
  });

  it("retries failed recipients with 130429 or missing wamid only", () => {
    expect(
      isRetryableFailedRecipient({
        status: "failed",
        error_code: 130429,
        whatsapp_message_id: null,
      }),
    ).toBe(true);

    // Rate limit even if a wamid existed
    expect(
      isRetryableFailedRecipient({
        status: "failed",
        error_code: 130429,
        whatsapp_message_id: "wamid.123",
      }),
    ).toBe(true);

    // Never received a wamid and not a permanent failure
    expect(
      isRetryableFailedRecipient({
        status: "failed",
        error_code: null,
        error_message: "Network timeout",
        whatsapp_message_id: null,
      }),
    ).toBe(true);
  });

  it("strictly excludes permanent failures (131026, 131049, 130472) and delivered/read/replied", () => {
    for (const code of [131026, 131049, 130472]) {
      expect(
        isRetryableFailedRecipient({
          status: "failed",
          error_code: code,
          whatsapp_message_id: null,
        }),
      ).toBe(false);
      // Even on historical rows without error_code column populated
      expect(
        isRetryableFailedRecipient({
          status: "failed",
          error_code: null,
          error_message: `[${code}] Permanent`,
          whatsapp_message_id: null,
        }),
      ).toBe(false);
    }

    for (const status of ["pending", "sent", "delivered", "read", "replied"]) {
      expect(
        isRetryableFailedRecipient({
          status,
          error_code: 130429,
          whatsapp_message_id: null,
        }),
      ).toBe(false);
    }

    // Async failure with a wamid and non-rate-limit error is excluded
    expect(
      isRetryableFailedRecipient({
        status: "failed",
        error_code: 131047,
        whatsapp_message_id: "wamid.456",
      }),
    ).toBe(false);
  });
});
