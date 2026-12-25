import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Keypair, Networks, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";

import type { Config } from "../src/config.js";
import {
  MalformedEventError,
  applyEvent,
  parseContractEvent,
  type ApplyResult,
  type RawContractEvent,
} from "../src/handlers.js";
import { Logger, type LogRecord } from "../src/logger.js";
import { Poller, type EventRpc, type RetryPolicy } from "../src/poller.js";
import {
  RelayStore,
  StoreError,
  type DealRecord,
  type RelayState,
} from "../src/store.js";

const PAYER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
const PAYEE = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const ARBITER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();
const ADMIN = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).publicKey();
const FEE_RECIPIENT = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5)).publicKey();
const CALLER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 6)).publicKey();
const CONTRACT_ID = "CA43UELWFPN2YF2H77XIVCWR7KMBG66VHMKOOHO2YMD4Q5ODDGDRABZV";
const TOKEN_ID = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

// --- ScVal helpers -------------------------------------------------------

function scSymbol(value: string): xdr.ScVal {
  return xdr.ScVal.scvSymbol(value);
}

function scAddress(value: string): xdr.ScVal {
  return nativeToScVal(value, { type: "address" });
}

function scU64(value: bigint): xdr.ScVal {
  return nativeToScVal(value, { type: "u64" });
}

function scI128(value: bigint): xdr.ScVal {
  return nativeToScVal(value, { type: "i128" });
}

function scU32(value: number): xdr.ScVal {
  return nativeToScVal(value, { type: "u32" });
}

function scBool(value: boolean): xdr.ScVal {
  return xdr.ScVal.scvBool(value);
}

/** Contract events encode named fields as a map keyed by field-name Symbols. */
function scMap(entries: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.entries(entries).map(
      ([key, val]) => new xdr.ScMapEntry({ key: scSymbol(key), val }),
    ),
  );
}

let eventSequence = 0;

interface RawOverrides {
  id?: string;
  ledger?: number;
  ledgerClosedAt?: string;
  txHash?: string;
  contractId?: string;
}

function nextEventId(): string {
  eventSequence += 1;
  return `${String(1_000_000 + eventSequence).padStart(19, "0")}-0000000001`;
}

function rawEvent(
  topics: xdr.ScVal[],
  value: xdr.ScVal,
  overrides: RawOverrides = {},
): RawContractEvent {
  const sequence = eventSequence + 1;
  const ledger = overrides.ledger ?? 1_000 + sequence;
  return {
    id: overrides.id ?? nextEventId(),
    ledger,
    ledgerClosedAt: overrides.ledgerClosedAt ?? `2026-12-25T00:00:${String(sequence % 60).padStart(2, "0")}Z`,
    txHash: overrides.txHash ?? String(sequence).padStart(64, "a"),
    contractId: overrides.contractId ?? CONTRACT_ID,
    topic: topics,
    value,
  };
}

// --- Contract event builders (match orinex-core events.rs) ---------------

function initEvent(
  overrides: RawOverrides = {},
  fields: Partial<Record<"admin" | "token" | "fee_recipient", string>> & { fee_bps?: number } = {},
): RawContractEvent {
  return rawEvent(
    [scSymbol("init")],
    scMap({
      admin: scAddress(fields.admin ?? ADMIN),
      token: scAddress(fields.token ?? TOKEN_ID),
      fee_recipient: scAddress(fields.fee_recipient ?? FEE_RECIPIENT),
      fee_bps: scU32(fields.fee_bps ?? 250),
    }),
    overrides,
  );
}

function cfgFeeEvent(feeBps: number, overrides: RawOverrides = {}): RawContractEvent {
  return rawEvent(
    [scSymbol("cfg"), scSymbol("fee")],
    scMap({ fee_bps: scU32(feeBps) }),
    overrides,
  );
}

function cfgPayoutEvent(
  recipient: string,
  overrides: RawOverrides = {},
): RawContractEvent {
  return rawEvent(
    [scSymbol("cfg"), scSymbol("payout")],
    scMap({ fee_recipient: scAddress(recipient) }),
    overrides,
  );
}

function dealCreatedEvent(
  dealId: bigint,
  overrides: RawOverrides = {},
  fields: Partial<{
    payer: string;
    payee: string;
    arbiter: string;
    amount: bigint;
    deadline: bigint;
  }> = {},
): RawContractEvent {
  return rawEvent(
    [scSymbol("deal"), scSymbol("created"), scU64(dealId)],
    scMap({
      payer: scAddress(fields.payer ?? PAYER),
      payee: scAddress(fields.payee ?? PAYEE),
      arbiter: scAddress(fields.arbiter ?? ARBITER),
      amount: scI128(fields.amount ?? 10_000_000n),
      deadline: scU64(fields.deadline ?? 1_800_000_000n),
    }),
    overrides,
  );
}

function dealFundedEvent(
  dealId: bigint,
  overrides: RawOverrides = {},
  fields: Partial<{ payer: string; amount: bigint }> = {},
): RawContractEvent {
  return rawEvent(
    [scSymbol("deal"), scSymbol("funded"), scU64(dealId)],
    scMap({
      payer: scAddress(fields.payer ?? PAYER),
      amount: scI128(fields.amount ?? 10_000_000n),
    }),
    overrides,
  );
}

function dealReleasedEvent(
  dealId: bigint,
  overrides: RawOverrides = {},
  fields: Partial<{ payee: string; net: bigint; fee: bigint }> = {},
): RawContractEvent {
  return rawEvent(
    [scSymbol("deal"), scSymbol("released"), scU64(dealId)],
    scMap({
      payee: scAddress(fields.payee ?? PAYEE),
      net: scI128(fields.net ?? 9_750_000n),
      fee: scI128(fields.fee ?? 250_000n),
    }),
    overrides,
  );
}

function dealRefundedEvent(
  dealId: bigint,
  overrides: RawOverrides = {},
  fields: Partial<{ payer: string; amount: bigint }> = {},
): RawContractEvent {
  return rawEvent(
    [scSymbol("deal"), scSymbol("refunded"), scU64(dealId)],
    scMap({
      payer: scAddress(fields.payer ?? PAYER),
      amount: scI128(fields.amount ?? 10_000_000n),
    }),
    overrides,
  );
}

function dealDisputedEvent(
  dealId: bigint,
  overrides: RawOverrides = {},
  fields: Partial<{ caller: string }> = {},
): RawContractEvent {
  return rawEvent(
    [scSymbol("deal"), scSymbol("disputed"), scU64(dealId)],
    scMap({ caller: scAddress(fields.caller ?? CALLER) }),
    overrides,
  );
}

function dealResolvedEvent(
  dealId: bigint,
  overrides: RawOverrides = {},
  fields: Partial<{ released_to_payee: boolean; net: bigint; fee: bigint }> = {},
): RawContractEvent {
  return rawEvent(
    [scSymbol("deal"), scSymbol("resolved"), scU64(dealId)],
    scMap({
      released_to_payee: scBool(fields.released_to_payee ?? true),
      net: scI128(fields.net ?? 9_750_000n),
      fee: scI128(fields.fee ?? 250_000n),
    }),
    overrides,
  );
}

// --- Test utilities ------------------------------------------------------

function emptyState(): RelayState {
  return {
    version: 1,
    cursor: null,
    lastLedger: null,
    config: null,
    deals: {},
    processedEvents: {},
    rejectedEvents: {},
  };
}

function testLogger(): { logger: Logger; records: LogRecord[] } {
  const records: LogRecord[] = [];
  const logger = new Logger({
    level: "debug",
    now: () => "2026-12-25T00:00:00.000Z",
    sink: (line) => {
      records.push(JSON.parse(line) as LogRecord);
    },
  });
  return { logger, records };
}

function applyAll(
  state: RelayState,
  events: RawContractEvent[],
  logger: Logger,
): ApplyResult[] {
  const ctx = { contractId: CONTRACT_ID, logger };
  return events.map((event) => applyEvent(state, event, ctx));
}

function expectDeal(state: RelayState, dealId: string): DealRecord {
  const deal = state.deals[dealId];
  if (deal === undefined) {
    throw new Error(`deal ${dealId} was not indexed`);
  }
  return deal;
}

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orinex-relay-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function pollerConfig(statePath: string): Config {
  return {
    network: "testnet",
    rpcUrl: "https://example.invalid",
    networkPassphrase: Networks.TESTNET,
    contractId: CONTRACT_ID,
    startLedger: 500,
    pollIntervalMs: 10,
    statePath,
    logLevel: "debug",
  };
}

function rpcPage(
  events: RawContractEvent[],
  cursor: string,
  latestLedger = 2_000,
  oldestLedger = 1,
): rpc.Api.GetEventsResponse {
  return {
    events: events as unknown as rpc.Api.EventResponse[],
    cursor,
    latestLedger,
    oldestLedger,
    latestLedgerCloseTime: "2026-12-25T00:00:00Z",
    oldestLedgerCloseTime: "2026-12-25T00:00:00Z",
  };
}

// --- Decoding ------------------------------------------------------------

describe("contract event decoding", () => {
  it("decodes every Orinex escrow event type", () => {
    expect(parseContractEvent(initEvent())).toEqual({
      type: "init",
      data: {
        admin: ADMIN,
        token: TOKEN_ID,
        feeRecipient: FEE_RECIPIENT,
        feeBps: 250,
      },
    });
    expect(parseContractEvent(cfgFeeEvent(120))).toEqual({
      type: "cfg.fee",
      data: { feeBps: 120 },
    });
    expect(parseContractEvent(cfgPayoutEvent(ADMIN))).toEqual({
      type: "cfg.payout",
      data: { feeRecipient: ADMIN },
    });
    expect(parseContractEvent(dealCreatedEvent(7n))).toEqual({
      type: "deal.created",
      data: {
        dealId: 7n,
        payer: PAYER,
        payee: PAYEE,
        arbiter: ARBITER,
        amount: 10_000_000n,
        deadline: 1_800_000_000n,
      },
    });
    expect(parseContractEvent(dealFundedEvent(7n))).toEqual({
      type: "deal.funded",
      data: { dealId: 7n, payer: PAYER, amount: 10_000_000n },
    });
    expect(parseContractEvent(dealReleasedEvent(7n))).toEqual({
      type: "deal.released",
      data: {
        dealId: 7n,
        payee: PAYEE,
        net: 9_750_000n,
        fee: 250_000n,
      },
    });
    expect(parseContractEvent(dealRefundedEvent(7n))).toEqual({
      type: "deal.refunded",
      data: { dealId: 7n, payer: PAYER, amount: 10_000_000n },
    });
    expect(parseContractEvent(dealDisputedEvent(7n))).toEqual({
      type: "deal.disputed",
      data: { dealId: 7n, caller: CALLER },
    });
    expect(parseContractEvent(dealResolvedEvent(7n))).toEqual({
      type: "deal.resolved",
      data: {
        dealId: 7n,
        releasedToPayee: true,
        net: 9_750_000n,
        fee: 250_000n,
      },
    });
  });

  it("handles fees at the protocol boundaries", () => {
    expect(parseContractEvent(cfgFeeEvent(0))).toMatchObject({
      type: "cfg.fee",
      data: { feeBps: 0 },
    });
    expect(parseContractEvent(cfgFeeEvent(1_000))).toMatchObject({
      type: "cfg.fee",
      data: { feeBps: 1_000 },
    });
    expect(parseContractEvent(dealReleasedEvent(1n, {}, { net: 10_000_000n, fee: 0n }))).toMatchObject({
      type: "deal.released",
      data: { fee: 0n, net: 10_000_000n },
    });
  });

  it("throws MalformedEventError for unknown topics", () => {
    const unknown = rawEvent([scSymbol("mystery")], scMap({ x: scU64(1n) }));
    expect(() => parseContractEvent(unknown)).toThrow(MalformedEventError);
    expect(() => parseContractEvent(unknown)).toThrow(/unknown event topics/);

    const unknownCfg = rawEvent(
      [scSymbol("cfg"), scSymbol("paused")],
      scMap({ paused: scBool(true) }),
    );
    expect(() => parseContractEvent(unknownCfg)).toThrow(/unknown config event/);

    const unknownAction = rawEvent(
      [scSymbol("deal"), scSymbol("cancelled"), scU64(1n)],
      scMap({}),
    );
    expect(() => parseContractEvent(unknownAction)).toThrow(/unknown deal action/);
  });

  it("throws MalformedEventError for malformed payloads", () => {
    const missingField = rawEvent(
      [scSymbol("deal"), scSymbol("created"), scU64(1n)],
      scMap({
        payer: scAddress(PAYER),
        payee: scAddress(PAYEE),
        arbiter: scAddress(ARBITER),
        deadline: scU64(1_800_000_000n),
      }),
    );
    expect(() => parseContractEvent(missingField)).toThrow(/missing required field\(s\): amount/);

    const extraField = rawEvent(
      [scSymbol("cfg"), scSymbol("fee")],
      scMap({ fee_bps: scU32(100), extra: scBool(true) }),
    );
    expect(() => parseContractEvent(extraField)).toThrow(/unexpected field\(s\): extra/);

    const badAddress = rawEvent(
      [scSymbol("deal"), scSymbol("created"), scU64(1n)],
      scMap({
        payer: xdr.ScVal.scvString("not-an-address"),
        payee: scAddress(PAYEE),
        arbiter: scAddress(ARBITER),
        amount: scI128(10_000_000n),
        deadline: scU64(1_800_000_000n),
      }),
    );
    expect(() => parseContractEvent(badAddress)).toThrow(
      /must be a Stellar account or contract address/,
    );

    expect(() =>
      parseContractEvent(dealCreatedEvent(1n, {}, { amount: 0n })),
    ).toThrow(/must be positive/);

    expect(() => parseContractEvent(cfgFeeEvent(1_001))).toThrow(
      /exceeds the protocol cap of 1000/,
    );

    expect(() =>
      parseContractEvent(rawEvent([scSymbol("init")], scMap({ admin: scAddress(ADMIN) }))),
    ).toThrow(/missing required field\(s\)/);

    expect(() => parseContractEvent(rawEvent([], scMap({})))).toThrow(/no topics/);
  });
});

// --- State application ---------------------------------------------------

describe("contract event application", () => {
  it("projects protocol config from init, cfg.fee and cfg.payout events", () => {
    const { logger } = testLogger();
    const state = emptyState();

    const results = applyAll(
      state,
      [initEvent(), cfgFeeEvent(100), cfgPayoutEvent(ADMIN)],
      logger,
    );

    expect(results.map((result) => result.status)).toEqual([
      "applied",
      "applied",
      "applied",
    ]);
    expect(state.config).toEqual({
      admin: ADMIN,
      token: TOKEN_ID,
      feeRecipient: ADMIN,
      feeBps: 100,
      updatedLedger: state.config?.updatedLedger,
      updatedAt: state.config?.updatedAt,
    });
    expect(Object.keys(state.processedEvents)).toHaveLength(3);
  });

  it("keeps config updates coherent when init was not indexed", () => {
    const { logger } = testLogger();
    const state = emptyState();

    applyAll(state, [cfgFeeEvent(300)], logger);

    expect(state.config).toMatchObject({
      admin: null,
      token: null,
      feeRecipient: null,
      feeBps: 300,
    });
  });

  it("tracks a released deal through created, funded and released", () => {
    const { logger } = testLogger();
    const state = emptyState();

    const results = applyAll(
      state,
      [
        dealCreatedEvent(1n, { ledger: 100 }),
        dealFundedEvent(1n, { ledger: 101 }),
        dealReleasedEvent(1n, { ledger: 102 }),
      ],
      logger,
    );

    expect(results.every((result) => result.status === "applied")).toBe(true);
    const deal = expectDeal(state, "1");
    expect(deal).toMatchObject({
      id: "1",
      payer: PAYER,
      payee: PAYEE,
      arbiter: ARBITER,
      amount: "10000000",
      deadline: "1800000000",
      status: "Released",
      createdLedger: 100,
      fundedLedger: 101,
      settlement: {
        kind: "released",
        ledger: 102,
        net: "9750000",
        fee: "250000",
        amount: null,
        releasedToPayee: null,
      },
    });
  });

  it("tracks refunded deals", () => {
    const { logger } = testLogger();
    const state = emptyState();

    applyAll(
      state,
      [
        dealCreatedEvent(2n, { ledger: 100 }),
        dealFundedEvent(2n, { ledger: 101 }),
        dealRefundedEvent(2n, { ledger: 102 }),
      ],
      logger,
    );

    expect(expectDeal(state, "2")).toMatchObject({
      status: "Refunded",
      amount: "10000000",
      settlement: {
        kind: "refunded",
        ledger: 102,
        amount: "10000000",
        net: null,
        fee: null,
      },
    });
  });

  it("tracks disputed deals settled for the payee and for the payer", () => {
    const { logger } = testLogger();

    const releasedState = emptyState();
    applyAll(
      releasedState,
      [
        dealCreatedEvent(3n, { ledger: 100 }),
        dealFundedEvent(3n, { ledger: 101 }),
        dealDisputedEvent(3n, { ledger: 102 }),
        dealResolvedEvent(
          3n,
          { ledger: 103 },
          { released_to_payee: true, net: 9_750_000n, fee: 250_000n },
        ),
      ],
      logger,
    );
    expect(expectDeal(releasedState, "3")).toMatchObject({
      status: "Released",
      disputedBy: CALLER,
      disputedLedger: 102,
      settlement: {
        kind: "released",
        ledger: 103,
        net: "9750000",
        fee: "250000",
        amount: null,
        releasedToPayee: true,
      },
    });

    const refundedState = emptyState();
    applyAll(
      refundedState,
      [
        dealCreatedEvent(4n, { ledger: 100 }),
        dealFundedEvent(4n, { ledger: 101 }),
        dealDisputedEvent(4n, { ledger: 102 }),
        dealResolvedEvent(
          4n,
          { ledger: 103 },
          { released_to_payee: false, net: 10_000_000n, fee: 0n },
        ),
      ],
      logger,
    );
    expect(expectDeal(refundedState, "4")).toMatchObject({
      status: "Refunded",
      settlement: {
        kind: "refunded",
        ledger: 103,
        net: "10000000",
        fee: "0",
        amount: "10000000",
        releasedToPayee: false,
      },
    });
  });

  it("can index funded deals when the created event predates START_LEDGER", () => {
    const { logger } = testLogger();
    const state = emptyState();

    const result = applyAll(state, [dealFundedEvent(9n, { ledger: 200 })], logger)[0];

    expect(result?.status).toBe("applied");
    expect(expectDeal(state, "9")).toMatchObject({
      id: "9",
      payer: PAYER,
      amount: "10000000",
      status: "Funded",
      createdLedger: null,
    });
  });

  it("rejects invalid state transitions and keeps the deal unchanged", () => {
    const { logger, records } = testLogger();
    const state = emptyState();
    applyAll(state, [dealCreatedEvent(5n, { ledger: 100 })], logger);
    const before = structuredClone(expectDeal(state, "5"));

    const results = applyAll(
      state,
      [
        dealReleasedEvent(5n, { ledger: 101 }),
        dealResolvedEvent(5n, { ledger: 102 }),
      ],
      logger,
    );

    expect(results).toMatchObject([
      { status: "rejected", eventType: "deal.released" },
      { status: "rejected", eventType: "deal.resolved" },
    ]);
    expect(expectDeal(state, "5")).toEqual(before);
    expect(Object.keys(state.rejectedEvents)).toHaveLength(2);
    expect(records.some((record) => record.level === "error" && record.msg === "contract event rejected")).toBe(true);
  });

  it("rejects duplicate deal.created for the same deal id", () => {
    const { logger } = testLogger();
    const state = emptyState();

    applyAll(
      state,
      [dealCreatedEvent(6n, { ledger: 100 }), dealCreatedEvent(6n, { ledger: 101 })],
      logger,
    );

    expect(Object.keys(state.deals)).toEqual(["6"]);
    expect(Object.values(state.rejectedEvents)[0]?.reason).toMatch(/already indexed/);
  });
});

// --- Rejection visibility and structured logging -------------------------

describe("unknown and malformed events", () => {
  it("rejects unknown events visibly with structured log fields", () => {
    const { logger, records } = testLogger();
    const state = emptyState();
    const unknown = rawEvent([scSymbol("mystery")], scMap({ value: scU64(42n) }), {
      ledger: 777,
      txHash: "f".repeat(64),
    });

    const result = applyEvent(state, unknown, { contractId: CONTRACT_ID, logger });

    expect(result).toMatchObject({
      status: "rejected",
      eventId: unknown.id,
      eventType: "unknown",
    });
    expect(state.rejectedEvents[unknown.id]).toMatchObject({
      eventId: unknown.id,
      ledger: 777,
      txHash: "f".repeat(64),
      eventType: "unknown",
    });
    expect(state.rejectedEvents[unknown.id]?.reason).toMatch(/unknown event topics/);
    const rejection = records.find((record) => record.msg === "contract event rejected");
    expect(rejection).toMatchObject({
      level: "error",
      ledger: 777,
      txHash: "f".repeat(64),
      contractId: CONTRACT_ID,
      eventType: "unknown",
      eventId: unknown.id,
    });
    expect(rejection?.reason).toMatch(/unknown event topics/);
  });

  it("rejects malformed payloads and keeps state untouched", () => {
    const { logger, records } = testLogger();
    const state = emptyState();
    const malformed = dealCreatedEvent(1n, { ledger: 501 }, { amount: -5n });

    const result = applyEvent(state, malformed, { contractId: CONTRACT_ID, logger });

    expect(result.status).toBe("rejected");
    expect(state.deals).toEqual({});
    expect(state.processedEvents).toEqual({});
    expect(state.rejectedEvents[malformed.id]?.reason).toMatch(/must be positive/);
    expect(records.some((record) => record.level === "error")).toBe(true);
  });

  it("rejects events from another contract id", () => {
    const { logger } = testLogger();
    const state = emptyState();
    const foreign = initEvent({ contractId: TOKEN_ID });

    const result = applyEvent(state, foreign, { contractId: CONTRACT_ID, logger });

    expect(result).toMatchObject({ status: "rejected", eventType: "unknown" });
    expect(state.rejectedEvents[foreign.id]?.reason).toMatch(/does not match configured contract/);
  });

  it("logs applied events with ledger, txHash, contractId and eventType", () => {
    const { logger, records } = testLogger();
    const state = emptyState();
    const event = dealFundedEvent(1n, { ledger: 321, txHash: "b".repeat(64) });

    applyEvent(state, event, { contractId: CONTRACT_ID, logger });

    const applied = records.find((record) => record.msg === "contract event applied");
    expect(applied).toMatchObject({
      level: "info",
      ledger: 321,
      txHash: "b".repeat(64),
      contractId: CONTRACT_ID,
      eventType: "deal.funded",
      eventId: event.id,
      dealId: "1",
    });
  });
});

// --- Idempotency ---------------------------------------------------------

describe("event idempotency", () => {
  it("applies each event id once", () => {
    const { logger, records } = testLogger();
    const state = emptyState();
    const created = dealCreatedEvent(1n, { ledger: 100 });
    const funded = dealFundedEvent(1n, { ledger: 101 });

    const first = applyAll(state, [created, funded], logger);
    const afterFirst = structuredClone(state);
    const second = applyAll(state, [created, funded], logger);

    expect(first.map((result) => result.status)).toEqual(["applied", "applied"]);
    expect(second).toMatchObject([
      { status: "duplicate", eventType: "deal.created" },
      { status: "duplicate", eventType: "deal.funded" },
    ]);
    expect(state).toEqual(afterFirst);
    expect(Object.keys(state.processedEvents)).toEqual([created.id, funded.id]);
    expect(state.processedEvents[created.id]).toMatchObject({
      eventId: created.id,
      eventType: "deal.created",
      ledger: 100,
    });
    expect(records.filter((record) => record.msg === "duplicate event skipped")).toHaveLength(2);
  });

  it("does not re-apply or re-log an already rejected event", () => {
    const { logger, records } = testLogger();
    const state = emptyState();
    const unknown = rawEvent([scSymbol("mystery")], scMap({}));

    applyEvent(state, unknown, { contractId: CONTRACT_ID, logger });
    const errorsAfterFirst = records.filter((record) => record.level === "error").length;
    const snapshot = structuredClone(state);

    const second = applyEvent(state, unknown, { contractId: CONTRACT_ID, logger });

    expect(second).toMatchObject({ status: "duplicate", eventId: unknown.id });
    expect(state).toEqual(snapshot);
    expect(records.filter((record) => record.level === "error")).toHaveLength(errorsAfterFirst);
  });
});

// --- Store: atomic cursor + state, restart, rollback ---------------------

describe("cursor and state persistence", () => {
  it("commits cursor and indexed state together", async () => {
    const dir = await tempDir();
    const path = join(dir, "state.json");
    const { logger } = testLogger();
    const store = await RelayStore.open({ path, logger });

    const created = dealCreatedEvent(1n, { ledger: 100 });
    const funded = dealFundedEvent(1n, { ledger: 101 });
    const results = await store.transact((draft) => {
      const outcomes = applyAll(draft, [created, funded], logger);
      draft.cursor = "cursor-1";
      draft.lastLedger = 101;
      return outcomes;
    });

    expect(results.map((result) => result.status)).toEqual(["applied", "applied"]);
    expect(store.getCursor()).toEqual({ cursor: "cursor-1", lastLedger: 101 });

    const onDisk = JSON.parse(await readFile(path, "utf8")) as RelayState;
    expect(onDisk.cursor).toBe("cursor-1");
    expect(onDisk.lastLedger).toBe(101);
    expect(onDisk.deals["1"]?.status).toBe("Funded");
    expect(onDisk.processedEvents[created.id]?.eventType).toBe("deal.created");
  });

  it("restores cursor and state after a restart", async () => {
    const dir = await tempDir();
    const path = join(dir, "state.json");
    const { logger } = testLogger();
    const first = await RelayStore.open({ path, logger });

    await first.transact((draft) => {
      applyAll(
        draft,
        [
          dealCreatedEvent(1n, { ledger: 100 }),
          dealFundedEvent(1n, { ledger: 101 }),
          dealReleasedEvent(1n, { ledger: 102 }),
        ],
        logger,
      );
      draft.cursor = "cursor-restart";
      draft.lastLedger = 102;
    });

    const reopened = await RelayStore.open({ path, logger });
    expect(reopened.getCursor()).toEqual({ cursor: "cursor-restart", lastLedger: 102 });
    expect(expectDeal(reopened.snapshot(), "1").status).toBe("Released");
  });

  it("replays a page idempotently after a crash before commit", async () => {
    const dir = await tempDir();
    const path = join(dir, "state.json");
    const { logger } = testLogger();
    const store = await RelayStore.open({ path, logger });
    const events = [dealCreatedEvent(1n, { ledger: 100 }), dealFundedEvent(1n, { ledger: 101 })];

    await store.transact((draft) => {
      applyAll(draft, events, logger);
      draft.cursor = "cursor-1";
      draft.lastLedger = 101;
    });
    const afterCommit = store.snapshot();

    const replays = await store.transact((draft) => {
      const outcomes = applyAll(draft, events, logger);
      draft.cursor = "cursor-1";
      draft.lastLedger = 101;
      return outcomes;
    });

    expect(replays.map((result) => result.status)).toEqual(["duplicate", "duplicate"]);
    expect(store.snapshot()).toEqual(afterCommit);
  });

  it("rolls back the draft when a transaction fails", async () => {
    const dir = await tempDir();
    const path = join(dir, "state.json");
    const { logger } = testLogger();
    const store = await RelayStore.open({ path, logger });
    await store.transact((draft) => {
      applyAll(draft, [dealCreatedEvent(1n, { ledger: 100 })], logger);
      draft.cursor = "cursor-1";
      draft.lastLedger = 100;
    });
    const before = store.snapshot();

    await expect(
      store.transact((draft) => {
        applyAll(draft, [dealFundedEvent(1n, { ledger: 101 })], logger);
        draft.cursor = "cursor-broken";
        throw new Error("simulated failure after mutation");
      }),
    ).rejects.toThrow("simulated failure after mutation");

    expect(store.getCursor()).toEqual({ cursor: "cursor-1", lastLedger: 100 });
    expect(store.snapshot()).toEqual(before);
    const onDisk = JSON.parse(await readFile(path, "utf8")) as RelayState;
    expect(onDisk.cursor).toBe("cursor-1");
    expect(onDisk.deals["1"]?.status).toBe("Created");
  });

  it("fails fast on a corrupt state file", async () => {
    const dir = await tempDir();
    const path = join(dir, "state.json");
    await writeFile(path, "{ not json", "utf8");

    await expect(RelayStore.open({ path })).rejects.toBeInstanceOf(StoreError);
    await expect(RelayStore.open({ path })).rejects.toThrow(path);
  });
});

// --- Poller: pagination, cursor progression, bounded backoff -------------

describe("poller cursor progression", () => {
  it("paginates by cursor, commits state and resumes from the saved cursor", async () => {
    const dir = await tempDir();
    const path = join(dir, "state.json");
    const { logger, records } = testLogger();
    const store = await RelayStore.open({ path, logger });

    const pageEvents = [
      [dealCreatedEvent(1n, { ledger: 600 }), dealFundedEvent(1n, { ledger: 601 })],
      [dealReleasedEvent(1n, { ledger: 602 })],
    ];
    const requests: rpc.Api.GetEventsRequest[] = [];
    const pages = [
      rpcPage(pageEvents[0] ?? [], "cursor-1", 700),
      rpcPage(pageEvents[1] ?? [], "cursor-2", 700),
    ];
    const rpcClient: EventRpc = {
      async getEvents(request) {
        requests.push(request);
        const next = pages.shift();
        if (next === undefined) {
          throw new Error("unexpected extra getEvents call");
        }
        return next;
      },
    };

    const poller = new Poller({
      config: pollerConfig(path),
      logger,
      store,
      rpc: rpcClient,
      pageLimit: 2,
      sleep: async () => undefined,
    });

    await poller.pollCycle(new AbortController().signal);

    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({
      startLedger: 500,
      limit: 2,
      filters: [{ type: "contract", contractIds: [CONTRACT_ID] }],
    });
    expect(requests[0]).not.toHaveProperty("cursor");
    expect(requests[1]).toMatchObject({ cursor: "cursor-1", limit: 2 });
    expect(requests[1]).not.toHaveProperty("startLedger");
    expect(store.getCursor()).toEqual({ cursor: "cursor-2", lastLedger: 602 });
    expect(expectDeal(store.snapshot(), "1").status).toBe("Released");
    expect(
      records.some(
        (record) =>
          record.msg === "page processed" &&
          record.ledger === 602 &&
          record.applied === 1 &&
          record.cursor === "cursor-2",
      ),
    ).toBe(true);

    // Restart: the next poller must resume from the stored cursor, not START_LEDGER.
    const resumeRequests: rpc.Api.GetEventsRequest[] = [];
    const resumed = new Poller({
      config: pollerConfig(path),
      logger,
      store,
      rpc: {
        async getEvents(request) {
          resumeRequests.push(request);
          return rpcPage([], "cursor-3", 800);
        },
      },
      pageLimit: 2,
      sleep: async () => undefined,
    });
    await resumed.pollOnce(new AbortController().signal);

    expect(resumeRequests).toHaveLength(1);
    expect(resumeRequests[0]).toMatchObject({ cursor: "cursor-2" });
    expect(resumeRequests[0]).not.toHaveProperty("startLedger");
    expect(store.getCursor()).toEqual({ cursor: "cursor-2", lastLedger: 602 });
  });

  it("does not advance the cursor when the same page is replayed", async () => {
    const dir = await tempDir();
    const path = join(dir, "state.json");
    const { logger } = testLogger();
    const store = await RelayStore.open({ path, logger });
    const events = [dealCreatedEvent(1n, { ledger: 600 })];

    const firstPoller = new Poller({
      config: pollerConfig(path),
      logger,
      store,
      rpc: { async getEvents() { return rpcPage(events, "cursor-1"); } },
      pageLimit: 10,
      sleep: async () => undefined,
    });
    await firstPoller.pollOnce();

    const replayStore = await RelayStore.open({ path, logger });
    const replayPoller = new Poller({
      config: pollerConfig(path),
      logger,
      store: replayStore,
      rpc: { async getEvents() { return rpcPage(events, "cursor-1"); } },
      pageLimit: 10,
      sleep: async () => undefined,
    });
    const outcome = await replayPoller.pollOnce();

    expect(outcome).toMatchObject({ applied: 0, duplicates: 1, rejected: 0 });
    expect(replayStore.getCursor()).toEqual({ cursor: "cursor-1", lastLedger: 600 });
  });

  it("retries transient RPC failures with bounded backoff and keeps context", async () => {
    const dir = await tempDir();
    const path = join(dir, "state.json");
    const { logger, records } = testLogger();
    const store = await RelayStore.open({ path, logger });
    const delays: number[] = [];
    let calls = 0;

    const retry: RetryPolicy = { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 250 };
    const poller = new Poller({
      config: pollerConfig(path),
      logger,
      store,
      retry,
      pageLimit: 10,
      sleep: async (ms) => {
        delays.push(ms);
      },
      rpc: {
        async getEvents() {
          calls += 1;
          if (calls <= 3) {
            throw new Error(`rpc unavailable ${calls}`);
          }
          return rpcPage([dealCreatedEvent(1n, { ledger: 650 })], "cursor-after-retry");
        },
      },
    });

    const outcome = await poller.pollOnce();

    expect(calls).toBe(4);
    expect(delays).toEqual([100, 200, 250]);
    expect(outcome).toMatchObject({ applied: 1, cursor: "cursor-after-retry" });
    expect(store.getCursor()).toEqual({ cursor: "cursor-after-retry", lastLedger: 650 });
    const retries = records.filter((record) => record.msg === "getEvents failed; retrying");
    expect(retries).toHaveLength(3);
    expect(retries[0]).toMatchObject({
      level: "warn",
      contractId: CONTRACT_ID,
      startLedger: 500,
      attempt: 1,
      maxAttempts: 5,
      retryInMs: 100,
    });
    expect(retries[0]?.error).toMatchObject({ message: "rpc unavailable 1" });
  });

  it("keeps the cursor unchanged when retries are exhausted", async () => {
    const dir = await tempDir();
    const path = join(dir, "state.json");
    const { logger } = testLogger();
    const store = await RelayStore.open({ path, logger });
    const delays: number[] = [];

    const poller = new Poller({
      config: pollerConfig(path),
      logger,
      store,
      retry: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 20 },
      sleep: async (ms) => {
        delays.push(ms);
      },
      rpc: {
        async getEvents() {
          throw new Error("rpc down");
        },
      },
    });

    await expect(poller.pollOnce()).rejects.toThrow("rpc down");
    expect(delays).toEqual([10]);
    expect(store.getCursor()).toEqual({ cursor: null, lastLedger: null });
  });
});
