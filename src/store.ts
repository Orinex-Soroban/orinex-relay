/**
 * Cursor and indexed-state storage.
 *
 * The relay keeps its cursor and every indexed record in one JSON document.
 * `RelayStore.transact` applies state changes and the cursor advance in a
 * single atomic file replace (write temp file, fsync, rename), so a restart
 * can never see a cursor that is ahead of the applied state or the reverse.
 *
 * Idempotency key: the Soroban RPC event id (`EventResponse.id`). It is stable
 * across replays, so `processedEvents` and `rejectedEvents` are keyed by it.
 */

import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

import type { DealStatusName } from "@orinex-soroban/client";

import type { Logger } from "./logger.js";

/** Name of the per-event idempotency key stored in state. */
export const EVENT_IDEMPOTENCY_KEY = "eventId" as const;

export const STATE_VERSION = 1 as const;

/** Protocol configuration projected from `init`, `cfg.fee` and `cfg.payout`. */
export interface ContractConfigRecord {
  admin: string | null;
  token: string | null;
  feeRecipient: string | null;
  feeBps: number | null;
  updatedLedger: number;
  updatedAt: string;
}

/** Terminal settlement details for a deal. */
export interface DealSettlementRecord {
  kind: "released" | "refunded";
  ledger: number;
  closedAt: string;
  /** Net amount paid to the payee on release. */
  net: string | null;
  /** Protocol fee taken on release. */
  fee: string | null;
  /** Amount returned to the payer on refund. */
  amount: string | null;
  /** Set only when the settlement came from `resolve_dispute`. */
  releasedToPayee: boolean | null;
}

/** A deal projected from the contract events. Amounts are decimal strings. */
export interface DealRecord {
  id: string;
  payer: string | null;
  payee: string | null;
  arbiter: string | null;
  amount: string | null;
  deadline: string | null;
  status: DealStatusName;
  createdLedger: number | null;
  createdAt: string | null;
  fundedLedger: number | null;
  fundedAt: string | null;
  disputedLedger: number | null;
  disputedAt: string | null;
  disputedBy: string | null;
  settlement: DealSettlementRecord | null;
  updatedLedger: number;
  updatedAt: string;
}

/** An event that was applied to state. Keyed by its idempotency key. */
export interface ProcessedEventRecord {
  eventId: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  eventType: string;
}

/** An event rejected as unknown or malformed. Keyed by its idempotency key. */
export interface RejectedEventRecord extends ProcessedEventRecord {
  reason: string;
}

export interface RelayState {
  version: typeof STATE_VERSION;
  /** Last RPC cursor persisted after a fully applied page. */
  cursor: string | null;
  /** Highest ledger whose events were applied. */
  lastLedger: number | null;
  config: ContractConfigRecord | null;
  deals: Record<string, DealRecord>;
  processedEvents: Record<string, ProcessedEventRecord>;
  rejectedEvents: Record<string, RejectedEventRecord>;
}

export interface CursorState {
  cursor: string | null;
  lastLedger: number | null;
}

export interface RelayStoreOptions {
  /** Path of the local JSON state file. */
  path: string;
  /** Optional logger for storage diagnostics. */
  logger?: Logger;
}

/** Error raised for unreadable, corrupt or unwritable state storage. */
export class StoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StoreError";
  }
}

function emptyState(): RelayState {
  return {
    version: STATE_VERSION,
    cursor: null,
    lastLedger: null,
    config: null,
    deals: {},
    processedEvents: {},
    rejectedEvents: {},
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRecordMap(value: unknown): value is Record<string, unknown> {
  return isObject(value) && Object.values(value).every(isObject);
}

function parseState(raw: string, path: string): RelayState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new StoreError(`State file "${path}" is not valid JSON: ${errorMessage(error)}`, {
      cause: error,
    });
  }
  if (!isObject(parsed)) {
    throw new StoreError(`State file "${path}" must contain a JSON object`);
  }
  if (parsed.version !== STATE_VERSION) {
    throw new StoreError(
      `State file "${path}" has unsupported version ${String(parsed.version)} (expected ${STATE_VERSION})`,
    );
  }
  const { cursor, lastLedger, config, deals, processedEvents, rejectedEvents } = parsed;
  if (cursor !== null && typeof cursor !== "string") {
    throw new StoreError(`State file "${path}" has an invalid cursor field`);
  }
  if (lastLedger !== null && (typeof lastLedger !== "number" || !Number.isInteger(lastLedger))) {
    throw new StoreError(`State file "${path}" has an invalid lastLedger field`);
  }
  if (config !== null && !isObject(config)) {
    throw new StoreError(`State file "${path}" has an invalid config field`);
  }
  if (!isRecordMap(deals)) {
    throw new StoreError(`State file "${path}" has an invalid deals field`);
  }
  if (!isRecordMap(processedEvents)) {
    throw new StoreError(`State file "${path}" has an invalid processedEvents field`);
  }
  if (!isRecordMap(rejectedEvents)) {
    throw new StoreError(`State file "${path}" has an invalid rejectedEvents field`);
  }
  return {
    version: STATE_VERSION,
    cursor,
    lastLedger,
    config: config as ContractConfigRecord | null,
    deals: deals as Record<string, DealRecord>,
    processedEvents: processedEvents as Record<string, ProcessedEventRecord>,
    rejectedEvents: rejectedEvents as Record<string, RejectedEventRecord>,
  };
}

async function syncDirectory(directory: string): Promise<void> {
  try {
    const handle = await open(directory, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Directory fsync is not supported on every platform; the rename itself
    // is still atomic.
  }
}

async function writeStateFile(path: string, state: RelayState): Promise<void> {
  const directory = dirname(path);
  const tempPath = `${path}.${process.pid}.tmp`;
  const contents = `${JSON.stringify(state, null, 2)}\n`;
  try {
    await mkdir(directory, { recursive: true });
    const handle = await open(tempPath, "w");
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tempPath, path);
    await syncDirectory(directory);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw new StoreError(`Failed to persist state file "${path}": ${errorMessage(error)}`, {
      cause: error,
    });
  }
}

/**
 * Durable local store for cursor and indexed state.
 *
 * All writes are serialized. `transact` runs its callback on a copy of the
 * state; the copy is persisted atomically before it becomes the live state.
 * If the callback or the write throws, the live state is unchanged.
 */
export class RelayStore {
  private state: RelayState;
  private queue: Promise<void> = Promise.resolve();
  private readonly path: string;
  private readonly logger: Logger | undefined;

  private constructor(path: string, state: RelayState, logger?: Logger) {
    this.path = path;
    this.state = state;
    this.logger = logger;
  }

  /**
   * Open the state file, or start from empty state when it does not exist.
   *
   * @throws StoreError when the file exists but cannot be read or is corrupt.
   */
  static async open(options: RelayStoreOptions): Promise<RelayStore> {
    let state: RelayState;
    try {
      const raw = await readFile(options.path, "utf8");
      state = parseState(raw, options.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        state = emptyState();
      } else if (error instanceof StoreError) {
        throw error;
      } else {
        throw new StoreError(
          `Failed to read state file "${options.path}": ${errorMessage(error)}`,
          { cause: error },
        );
      }
    }
    options.logger?.info("state store opened", {
      path: options.path,
      cursor: state.cursor,
      lastLedger: state.lastLedger,
      deals: Object.keys(state.deals).length,
      processedEvents: Object.keys(state.processedEvents).length,
      rejectedEvents: Object.keys(state.rejectedEvents).length,
    });
    return new RelayStore(options.path, state, options.logger);
  }

  /** Current cursor and last processed ledger. */
  getCursor(): CursorState {
    return { cursor: this.state.cursor, lastLedger: this.state.lastLedger };
  }

  /** A deep copy of the current state, safe to read while transactions run. */
  snapshot(): RelayState {
    return structuredClone(this.state);
  }

  /**
   * Apply a state mutation and persist it atomically.
   *
   * The callback receives a mutable draft. It must not keep a reference to the
   * draft after it returns. The draft becomes live only after the atomic file
   * replace succeeds.
   */
  transact<T>(mutator: (draft: RelayState) => T | Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const draft = structuredClone(this.state);
      const result = await mutator(draft);
      await writeStateFile(this.path, draft);
      this.state = draft;
      this.logger?.debug("state committed", {
        path: this.path,
        cursor: draft.cursor,
        lastLedger: draft.lastLedger,
      });
      return result;
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Wait for queued transactions to finish. */
  async close(): Promise<void> {
    await this.queue;
  }
}
