/**
 * Soroban RPC event poller.
 *
 * Reads contract events page by page, applies them idempotently and advances
 * the stored cursor in the same atomic state transaction. Transient RPC and
 * storage errors use bounded exponential backoff; the poller never crashes on
 * a single failed request and never advances the cursor past unapplied events.
 */

import { rpc } from "@stellar/stellar-sdk";

import type { Config } from "./config.js";
import { applyEvent, type RawContractEvent } from "./handlers.js";
import type { LogFields, Logger } from "./logger.js";
import type { RelayStore } from "./store.js";

/** Minimal RPC surface the poller needs. `rpc.Server` satisfies it. */
export interface EventRpc {
  getEvents(request: rpc.Api.GetEventsRequest): Promise<rpc.Api.GetEventsResponse>;
}

export interface RetryPolicy {
  /** Total attempts per RPC call, including the first. */
  maxAttempts: number;
  /** Delay before the first retry. Doubles after each failure. */
  baseDelayMs: number;
  /** Upper bound for any single retry delay. */
  maxDelayMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = Object.freeze({
  maxAttempts: 5,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
});

export const DEFAULT_PAGE_LIMIT = 100;

export interface PollerOptions {
  config: Config;
  logger: Logger;
  store: RelayStore;
  /** RPC client override, for tests. */
  rpc?: EventRpc;
  retry?: RetryPolicy;
  /** Maximum events requested per `getEvents` call. */
  pageLimit?: number;
  /** Sleep override, for tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface PageOutcome {
  /** Number of events returned by the RPC page. */
  events: number;
  applied: number;
  duplicates: number;
  rejected: number;
  /** Cursor persisted after this page. */
  cursor: string | null;
  /** Last processed ledger persisted after this page. */
  lastLedger: number | null;
  latestLedger: number;
  oldestLedger: number;
  /** True when the page was full and pagination should continue. */
  hasMore: boolean;
}

/** Sleep that returns early when `signal` aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function compareEventIds(a: string, b: string): number {
  const left = parseEventId(a);
  const right = parseEventId(b);
  if (left !== null && right !== null) {
    if (left[0] !== right[0]) {
      return left[0] < right[0] ? -1 : 1;
    }
    if (left[1] !== right[1]) {
      return left[1] < right[1] ? -1 : 1;
    }
    return 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseEventId(id: string): [bigint, bigint] | null {
  const match = /^(\d+)-(\d+)$/.exec(id);
  if (match === null) {
    return null;
  }
  try {
    return [BigInt(match[1] ?? "0"), BigInt(match[2] ?? "0")];
  } catch {
    return null;
  }
}

function compareEvents(a: RawContractEvent, b: RawContractEvent): number {
  if (a.ledger !== b.ledger) {
    return a.ledger - b.ledger;
  }
  return compareEventIds(a.id, b.id);
}

export class Poller {
  private readonly config: Config;
  private readonly logger: Logger;
  private readonly store: RelayStore;
  private readonly rpc: EventRpc;
  private readonly retry: RetryPolicy;
  private readonly pageLimit: number;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(options: PollerOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.store = options.store;
    this.retry = options.retry ?? DEFAULT_RETRY_POLICY;
    this.pageLimit = options.pageLimit ?? DEFAULT_PAGE_LIMIT;
    this.sleepFn = options.sleep ?? sleep;
    this.rpc =
      options.rpc ??
      new rpc.Server(this.config.rpcUrl, {
        allowHttp: this.config.rpcUrl.startsWith("http://"),
      });
  }

  /** Run until `signal` aborts. Finishes the in-flight page before stopping. */
  async run(signal: AbortSignal): Promise<void> {
    this.logger.info("poller started", {
      contractId: this.config.contractId,
      network: this.config.network,
      rpcUrl: this.config.rpcUrl,
      startLedger: this.config.startLedger,
      pollIntervalMs: this.config.pollIntervalMs,
      ...this.store.getCursor(),
    });

    while (!signal.aborted) {
      try {
        await this.pollCycle(signal);
      } catch (error) {
        if (signal.aborted) {
          break;
        }
        this.logger.error("poll cycle failed; keeping cursor unchanged", {
          contractId: this.config.contractId,
          ...this.store.getCursor(),
          error,
        });
      }
      if (signal.aborted) {
        break;
      }
      await this.sleepFn(this.config.pollIntervalMs, signal);
    }

    this.logger.info("poller stopped", {
      contractId: this.config.contractId,
      ...this.store.getCursor(),
    });
  }

  /** Fetch and process pages until the RPC returns a partial page. */
  async pollCycle(signal: AbortSignal): Promise<void> {
    for (;;) {
      if (signal.aborted) {
        return;
      }
      const outcome = await this.pollOnce(signal);
      if (!outcome.hasMore) {
        return;
      }
    }
  }

  /** Fetch one page from RPC, apply it atomically and return the outcome. */
  async pollOnce(signal: AbortSignal = new AbortController().signal): Promise<PageOutcome> {
    const before = this.store.getCursor();
    const filters: rpc.Api.EventFilter[] = [
      { type: "contract", contractIds: [this.config.contractId] },
    ];
    const request: rpc.Api.GetEventsRequest =
      before.cursor !== null
        ? { filters, cursor: before.cursor, limit: this.pageLimit }
        : { filters, startLedger: this.config.startLedger, limit: this.pageLimit };

    const requestFields: LogFields = {
      contractId: this.config.contractId,
      ...(before.cursor !== null
        ? { cursor: before.cursor }
        : { startLedger: this.config.startLedger }),
      limit: this.pageLimit,
    };

    const page = await this.withRetry(
      "getEvents",
      requestFields,
      () => this.rpc.getEvents(request),
      signal,
    );

    if (
      before.cursor === null &&
      page.events.length > 0 &&
      this.config.startLedger < page.oldestLedger
    ) {
      this.logger.warn("startLedger is older than the RPC retention window", {
        contractId: this.config.contractId,
        ledger: page.oldestLedger,
        startLedger: this.config.startLedger,
      });
    }

    const sorted = [...(page.events as RawContractEvent[])].sort(compareEvents);
    const highestLedger =
      sorted.length === 0 ? null : Math.max(...sorted.map((event) => event.ledger));
    const hasMore = sorted.length >= this.pageLimit;

    if (sorted.length === 0) {
      this.logger.debug("no new events", {
        contractId: this.config.contractId,
        ...before,
        latestLedger: page.latestLedger,
      });
      return {
        events: 0,
        applied: 0,
        duplicates: 0,
        rejected: 0,
        cursor: before.cursor,
        lastLedger: before.lastLedger,
        latestLedger: page.latestLedger,
        oldestLedger: page.oldestLedger,
        hasMore: false,
      };
    }

    const nextCursor = typeof page.cursor === "string" && page.cursor !== "" ? page.cursor : null;
    if (nextCursor === null) {
      this.logger.warn("getEvents returned no cursor; keeping the previous cursor", {
        contractId: this.config.contractId,
        ...before,
        ledger: highestLedger ?? undefined,
      });
    }

    const ctx = { contractId: this.config.contractId, logger: this.logger };
    const counts = await this.store.transact((draft) => {
      let applied = 0;
      let duplicates = 0;
      let rejected = 0;
      for (const raw of sorted) {
        const result = applyEvent(draft, raw, ctx);
        if (result.status === "applied") {
          applied += 1;
        } else if (result.status === "duplicate") {
          duplicates += 1;
        } else {
          rejected += 1;
        }
      }
      if (nextCursor !== null) {
        draft.cursor = nextCursor;
      }
      if (highestLedger !== null) {
        draft.lastLedger =
          draft.lastLedger === null ? highestLedger : Math.max(draft.lastLedger, highestLedger);
      }
      return { applied, duplicates, rejected };
    });

    const cursorAfter = this.store.getCursor();
    const cursorAdvanced = nextCursor !== null && nextCursor !== before.cursor;

    this.logger.info("page processed", {
      contractId: this.config.contractId,
      ledger: highestLedger ?? undefined,
      cursor: cursorAfter.cursor,
      events: sorted.length,
      applied: counts.applied,
      duplicates: counts.duplicates,
      rejected: counts.rejected,
      latestLedger: page.latestLedger,
    });

    if (hasMore && !cursorAdvanced) {
      this.logger.warn("event cursor did not advance; stopping pagination for this cycle", {
        contractId: this.config.contractId,
        ledger: highestLedger ?? undefined,
        cursor: cursorAfter.cursor,
        events: sorted.length,
      });
      return {
        events: sorted.length,
        applied: counts.applied,
        duplicates: counts.duplicates,
        rejected: counts.rejected,
        cursor: cursorAfter.cursor,
        lastLedger: cursorAfter.lastLedger,
        latestLedger: page.latestLedger,
        oldestLedger: page.oldestLedger,
        hasMore: false,
      };
    }

    return {
      events: sorted.length,
      applied: counts.applied,
      duplicates: counts.duplicates,
      rejected: counts.rejected,
      cursor: cursorAfter.cursor,
      lastLedger: cursorAfter.lastLedger,
      latestLedger: page.latestLedger,
      oldestLedger: page.oldestLedger,
      hasMore,
    };
  }

  /**
   * Run `fn` with bounded exponential backoff.
   *
   * Each failure is logged with full context (attempt, delay, error cause).
   * When attempts are exhausted, the last error is rethrown so the caller can
   * keep the cursor unchanged and retry on the next poll cycle.
   */
  private async withRetry<T>(
    label: string,
    fields: LogFields,
    fn: () => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        return await fn();
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }
        if (attempt >= this.retry.maxAttempts) {
          throw error;
        }
        const delayMs = Math.min(
          this.retry.maxDelayMs,
          this.retry.baseDelayMs * 2 ** (attempt - 1),
        );
        this.logger.warn(`${label} failed; retrying`, {
          ...fields,
          attempt,
          maxAttempts: this.retry.maxAttempts,
          retryInMs: delayMs,
          error,
        });
        await this.sleepFn(delayMs, signal);
        if (signal.aborted) {
          throw error;
        }
      }
    }
  }
}
