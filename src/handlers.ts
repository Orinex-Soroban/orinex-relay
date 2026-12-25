/**
 * Contract event decoding and idempotent state application.
 *
 * Event map for the Orinex `primary` escrow contract (`orinex-core`,
 * `contracts/primary/src/events.rs`, soroban-sdk 30 `#[contractevent]`):
 *
 * | Topics                       | Data map keys                                  | Event type             |
 * | ---------------------------- | ---------------------------------------------- | ---------------------- |
 * | `("init",)`                  | `admin, token, fee_recipient, fee_bps`         | `init`                 |
 * | `("cfg", "fee")`             | `fee_bps`                                      | `cfg.fee`              |
 * | `("cfg", "payout")`          | `fee_recipient`                                | `cfg.payout`           |
 * | `("deal", "created", id)`    | `payer, payee, arbiter, amount, deadline`      | `deal.created`         |
 * | `("deal", "funded", id)`     | `payer, amount`                                | `deal.funded`          |
 * | `("deal", "released", id)`   | `payee, net, fee`                              | `deal.released`        |
 * | `("deal", "refunded", id)`   | `payer, amount`                                | `deal.refunded`        |
 * | `("deal", "disputed", id)`   | `caller`                                       | `deal.disputed`        |
 * | `("deal", "resolved", id)`   | `released_to_payee, net, fee`                  | `deal.resolved`        |
 *
 * Every event id is an idempotency key: re-applying a known id is a no-op.
 * Unknown topics, unexpected field sets and invalid transitions are rejected
 * visibly: they are logged at error level and recorded in `rejectedEvents`.
 */

import {
  DealStatus,
  MAX_FEE_BPS,
  dealStatusName,
} from "@orinex-soroban/client";
import { StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";

import type { Logger } from "./logger.js";
import type {
  ContractConfigRecord,
  DealRecord,
  RelayState,
} from "./store.js";

/** Raw event shape as returned by Soroban RPC `getEvents`. */
export interface RawContractEvent {
  id: string;
  ledger: number;
  ledgerClosedAt: string;
  txHash: string;
  contractId?: string;
  topic: xdr.ScVal[];
  value: xdr.ScVal;
}

export type EventType =
  | "init"
  | "cfg.fee"
  | "cfg.payout"
  | "deal.created"
  | "deal.funded"
  | "deal.released"
  | "deal.refunded"
  | "deal.disputed"
  | "deal.resolved";

export const KNOWN_EVENT_TYPES: readonly EventType[] = [
  "init",
  "cfg.fee",
  "cfg.payout",
  "deal.created",
  "deal.funded",
  "deal.released",
  "deal.refunded",
  "deal.disputed",
  "deal.resolved",
];

export interface InitEventData {
  admin: string;
  token: string;
  feeRecipient: string;
  feeBps: number;
}

export interface FeeUpdatedEventData {
  feeBps: number;
}

export interface FeeRecipientUpdatedEventData {
  feeRecipient: string;
}

export interface DealCreatedEventData {
  dealId: bigint;
  payer: string;
  payee: string;
  arbiter: string;
  amount: bigint;
  deadline: bigint;
}

export interface DealFundedEventData {
  dealId: bigint;
  payer: string;
  amount: bigint;
}

export interface DealReleasedEventData {
  dealId: bigint;
  payee: string;
  net: bigint;
  fee: bigint;
}

export interface DealRefundedEventData {
  dealId: bigint;
  payer: string;
  amount: bigint;
}

export interface DealDisputedEventData {
  dealId: bigint;
  caller: string;
}

export interface DisputeResolvedEventData {
  dealId: bigint;
  releasedToPayee: boolean;
  net: bigint;
  fee: bigint;
}

export type ParsedContractEvent =
  | { type: "init"; data: InitEventData }
  | { type: "cfg.fee"; data: FeeUpdatedEventData }
  | { type: "cfg.payout"; data: FeeRecipientUpdatedEventData }
  | { type: "deal.created"; data: DealCreatedEventData }
  | { type: "deal.funded"; data: DealFundedEventData }
  | { type: "deal.released"; data: DealReleasedEventData }
  | { type: "deal.refunded"; data: DealRefundedEventData }
  | { type: "deal.disputed"; data: DealDisputedEventData }
  | { type: "deal.resolved"; data: DisputeResolvedEventData };

/** Error raised when an event does not match the contract event schema. */
export class MalformedEventError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedEventError";
  }
}

export interface EventContext {
  /** Contract id the relay is configured to index. */
  contractId: string;
  logger: Logger;
}

export type ApplyResult =
  | { status: "applied"; eventId: string; eventType: EventType }
  | { status: "duplicate"; eventId: string; eventType: string }
  | { status: "rejected"; eventId: string; eventType: string; reason: string };

const MAX_U64 = (1n << 64n) - 1n;
const MAX_I128 = (1n << 127n) - 1n;
const MIN_I128 = -(1n << 127n);
const MAX_U32 = 0xffff_ffff;

const DEAL_ACTIONS = [
  "created",
  "funded",
  "released",
  "refunded",
  "disputed",
  "resolved",
] as const;

type DealAction = (typeof DEAL_ACTIONS)[number];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function typeName(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "bigint") return "bigint";
  return typeof value;
}

function formatTopicValue(value: unknown): string {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function describeTopics(topics: readonly unknown[]): string {
  return `[${topics.map((topic) => JSON.stringify(formatTopicValue(topic))).join(", ")}]`;
}

function expectDataMap(
  value: unknown,
  expectedFields: readonly string[],
): Record<string, unknown> {
  if (!isObject(value)) {
    throw new MalformedEventError(
      `event data must be a map, got ${typeName(value)}`,
    );
  }
  const missing = expectedFields.filter((field) => !Object.hasOwn(value, field));
  if (missing.length > 0) {
    throw new MalformedEventError(
      `event data is missing required field(s): ${missing.join(", ")}`,
    );
  }
  const unexpected = Object.keys(value).filter(
    (key) => !expectedFields.includes(key),
  );
  if (unexpected.length > 0) {
    throw new MalformedEventError(
      `event data has unexpected field(s): ${unexpected.join(", ")}`,
    );
  }
  return value;
}

function expectAddress(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    !(StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value))
  ) {
    throw new MalformedEventError(
      `field "${field}" must be a Stellar account or contract address`,
    );
  }
  return value;
}

function expectU64(value: unknown, field: string): bigint {
  if (typeof value !== "bigint") {
    throw new MalformedEventError(
      `field "${field}" must be a u64 integer, got ${typeName(value)}`,
    );
  }
  if (value < 0n || value > MAX_U64) {
    throw new MalformedEventError(
      `field "${field}" is outside the u64 range (got ${value.toString()})`,
    );
  }
  return value;
}

function expectDealId(value: unknown): bigint {
  const dealId = expectU64(value, "deal_id");
  if (dealId < 1n) {
    throw new MalformedEventError(
      `deal id topic must be >= 1 (got ${dealId.toString()})`,
    );
  }
  return dealId;
}

function expectAmount(
  value: unknown,
  field: string,
  options: { positive?: boolean } = {},
): bigint {
  if (typeof value !== "bigint") {
    throw new MalformedEventError(
      `field "${field}" must be an i128 integer, got ${typeName(value)}`,
    );
  }
  if (value < MIN_I128 || value > MAX_I128) {
    throw new MalformedEventError(
      `field "${field}" is outside the i128 range (got ${value.toString()})`,
    );
  }
  if (options.positive === true ? value <= 0n : value < 0n) {
    throw new MalformedEventError(
      `field "${field}" must be ${options.positive === true ? "positive" : "non-negative"} (got ${value.toString()})`,
    );
  }
  return value;
}

function expectFeeBps(value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_U32
  ) {
    throw new MalformedEventError(
      `field "fee_bps" must be a u32 integer, got ${typeName(value)}`,
    );
  }
  if (value > MAX_FEE_BPS) {
    throw new MalformedEventError(
      `field "fee_bps" exceeds the protocol cap of ${MAX_FEE_BPS} (got ${value})`,
    );
  }
  return value;
}

function expectBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new MalformedEventError(
      `field "${field}" must be a boolean, got ${typeName(value)}`,
    );
  }
  return value;
}

function decodeTopic(raw: RawContractEvent, index: number): unknown {
  const topic = raw.topic[index];
  if (topic === undefined) {
    throw new MalformedEventError(`event is missing topic ${index}`);
  }
  try {
    return scValToNative(topic);
  } catch (error) {
    throw new MalformedEventError(
      `topic ${index} could not be decoded: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function decodeValue(raw: RawContractEvent): unknown {
  try {
    return scValToNative(raw.value);
  } catch (error) {
    throw new MalformedEventError(
      `event data could not be decoded: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Decode one Soroban contract event into a typed event.
 *
 * @throws MalformedEventError for unknown topics, missing or extra fields,
 *   wrong value types, invalid addresses and out-of-range values.
 */
export function parseContractEvent(raw: RawContractEvent): ParsedContractEvent {
  if (!Array.isArray(raw.topic) || raw.topic.length === 0) {
    throw new MalformedEventError("event has no topics");
  }

  const topics = raw.topic.map((_topic, index) => decodeTopic(raw, index));
  const data = decodeValue(raw);
  const topic0 = topics[0];

  if (topic0 === "init") {
    if (topics.length !== 1) {
      throw new MalformedEventError(
        `"init" event must have exactly 1 topic, got ${topics.length}`,
      );
    }
    const fields = expectDataMap(data, [
      "admin",
      "token",
      "fee_recipient",
      "fee_bps",
    ]);
    return {
      type: "init",
      data: {
        admin: expectAddress(fields.admin, "admin"),
        token: expectAddress(fields.token, "token"),
        feeRecipient: expectAddress(fields.fee_recipient, "fee_recipient"),
        feeBps: expectFeeBps(fields.fee_bps),
      },
    };
  }

  if (topic0 === "cfg") {
    if (topics.length !== 2 || typeof topics[1] !== "string") {
      throw new MalformedEventError(
        `"cfg" event must have topics ("cfg", <name>), got ${describeTopics(topics)}`,
      );
    }
    if (topics[1] === "fee") {
      const fields = expectDataMap(data, ["fee_bps"]);
      return {
        type: "cfg.fee",
        data: { feeBps: expectFeeBps(fields.fee_bps) },
      };
    }
    if (topics[1] === "payout") {
      const fields = expectDataMap(data, ["fee_recipient"]);
      return {
        type: "cfg.payout",
        data: {
          feeRecipient: expectAddress(fields.fee_recipient, "fee_recipient"),
        },
      };
    }
    throw new MalformedEventError(
      `unknown config event ${describeTopics(topics)}`,
    );
  }

  if (topic0 === "deal") {
    if (topics.length !== 3) {
      throw new MalformedEventError(
        `"deal" event must have topics ("deal", <action>, <deal_id>), got ${describeTopics(topics)}`,
      );
    }
    const action = topics[1];
    if (typeof action !== "string" || !isDealAction(action)) {
      throw new MalformedEventError(
        `unknown deal action in event ${describeTopics(topics)}`,
      );
    }
    const dealId = expectDealId(topics[2]);
    return parseDealEvent(action, dealId, data);
  }

  throw new MalformedEventError(`unknown event topics ${describeTopics(topics)}`);
}

function isDealAction(value: string): value is DealAction {
  return (DEAL_ACTIONS as readonly string[]).includes(value);
}

function parseDealEvent(
  action: DealAction,
  dealId: bigint,
  data: unknown,
): ParsedContractEvent {
  switch (action) {
    case "created": {
      const fields = expectDataMap(data, [
        "payer",
        "payee",
        "arbiter",
        "amount",
        "deadline",
      ]);
      return {
        type: "deal.created",
        data: {
          dealId,
          payer: expectAddress(fields.payer, "payer"),
          payee: expectAddress(fields.payee, "payee"),
          arbiter: expectAddress(fields.arbiter, "arbiter"),
          amount: expectAmount(fields.amount, "amount", { positive: true }),
          deadline: expectU64(fields.deadline, "deadline"),
        },
      };
    }
    case "funded": {
      const fields = expectDataMap(data, ["payer", "amount"]);
      return {
        type: "deal.funded",
        data: {
          dealId,
          payer: expectAddress(fields.payer, "payer"),
          amount: expectAmount(fields.amount, "amount", { positive: true }),
        },
      };
    }
    case "released": {
      const fields = expectDataMap(data, ["payee", "net", "fee"]);
      return {
        type: "deal.released",
        data: {
          dealId,
          payee: expectAddress(fields.payee, "payee"),
          net: expectAmount(fields.net, "net"),
          fee: expectAmount(fields.fee, "fee"),
        },
      };
    }
    case "refunded": {
      const fields = expectDataMap(data, ["payer", "amount"]);
      return {
        type: "deal.refunded",
        data: {
          dealId,
          payer: expectAddress(fields.payer, "payer"),
          amount: expectAmount(fields.amount, "amount", { positive: true }),
        },
      };
    }
    case "disputed": {
      const fields = expectDataMap(data, ["caller"]);
      return {
        type: "deal.disputed",
        data: {
          dealId,
          caller: expectAddress(fields.caller, "caller"),
        },
      };
    }
    case "resolved": {
      const fields = expectDataMap(data, [
        "released_to_payee",
        "net",
        "fee",
      ]);
      return {
        type: "deal.resolved",
        data: {
          dealId,
          releasedToPayee: expectBoolean(fields.released_to_payee, "released_to_payee"),
          net: expectAmount(fields.net, "net"),
          fee: expectAmount(fields.fee, "fee"),
        },
      };
    }
  }
}

function newDeal(id: string, raw: RawContractEvent): DealRecord {
  return {
    id,
    payer: null,
    payee: null,
    arbiter: null,
    amount: null,
    deadline: null,
    status: dealStatusName(DealStatus.Created),
    createdLedger: null,
    createdAt: null,
    fundedLedger: null,
    fundedAt: null,
    disputedLedger: null,
    disputedAt: null,
    disputedBy: null,
    settlement: null,
    updatedLedger: raw.ledger,
    updatedAt: raw.ledgerClosedAt,
  };
}

function eventLogFields(
  raw: RawContractEvent,
  ctx: EventContext,
): {
  ledger: number;
  txHash: string;
  contractId: string;
  eventId: string;
} {
  return {
    ledger: raw.ledger,
    txHash: raw.txHash,
    contractId: raw.contractId ?? ctx.contractId,
    eventId: raw.id,
  };
}

function reject(
  state: RelayState,
  raw: RawContractEvent,
  ctx: EventContext,
  eventType: string,
  reason: string,
  extra?: Record<string, unknown>,
): ApplyResult {
  state.rejectedEvents[raw.id] = {
    eventId: raw.id,
    ledger: raw.ledger,
    ledgerClosedAt: raw.ledgerClosedAt,
    txHash: raw.txHash,
    eventType,
    reason,
  };
  ctx.logger.error("contract event rejected", {
    ...eventLogFields(raw, ctx),
    eventType,
    reason,
    ...extra,
  });
  return { status: "rejected", eventId: raw.id, eventType, reason };
}

function markApplied(
  state: RelayState,
  raw: RawContractEvent,
  eventType: EventType,
): void {
  state.processedEvents[raw.id] = {
    eventId: raw.id,
    ledger: raw.ledger,
    ledgerClosedAt: raw.ledgerClosedAt,
    txHash: raw.txHash,
    eventType,
  };
}

function applyConfigEvent(
  state: RelayState,
  raw: RawContractEvent,
  parsed: Extract<ParsedContractEvent, { type: "init" | "cfg.fee" | "cfg.payout" }>,
): void {
  const current: ContractConfigRecord = state.config ?? {
    admin: null,
    token: null,
    feeRecipient: null,
    feeBps: null,
    updatedLedger: raw.ledger,
    updatedAt: raw.ledgerClosedAt,
  };
  switch (parsed.type) {
    case "init":
      state.config = {
        admin: parsed.data.admin,
        token: parsed.data.token,
        feeRecipient: parsed.data.feeRecipient,
        feeBps: parsed.data.feeBps,
        updatedLedger: raw.ledger,
        updatedAt: raw.ledgerClosedAt,
      };
      return;
    case "cfg.fee":
      state.config = {
        ...current,
        feeBps: parsed.data.feeBps,
        updatedLedger: raw.ledger,
        updatedAt: raw.ledgerClosedAt,
      };
      return;
    case "cfg.payout":
      state.config = {
        ...current,
        feeRecipient: parsed.data.feeRecipient,
        updatedLedger: raw.ledger,
        updatedAt: raw.ledgerClosedAt,
      };
      return;
  }
}

function applyDealEvent(
  state: RelayState,
  raw: RawContractEvent,
  parsed: Exclude<ParsedContractEvent, { type: "init" | "cfg.fee" | "cfg.payout" }>,
): { deal: DealRecord } | { rejection: string } {
  const key = parsed.data.dealId.toString();
  const existing = state.deals[key];
  const closedAt = raw.ledgerClosedAt;

  switch (parsed.type) {
    case "deal.created": {
      const data = parsed.data;
      if (existing !== undefined) {
        return {
          rejection: `deal.created for deal ${key} but the deal is already indexed`,
        };
      }
      const deal: DealRecord = {
        ...newDeal(key, raw),
        payer: data.payer,
        payee: data.payee,
        arbiter: data.arbiter,
        amount: data.amount.toString(),
        deadline: data.deadline.toString(),
        status: dealStatusName(DealStatus.Created),
        createdLedger: raw.ledger,
        createdAt: closedAt,
      };
      state.deals[key] = deal;
      return { deal };
    }
    case "deal.funded": {
      const data = parsed.data;
      if (existing !== undefined && existing.status !== "Created") {
        return {
          rejection: `invalid transition for deal ${key}: funded after status ${existing.status}`,
        };
      }
      const deal: DealRecord = {
        ...(existing ?? newDeal(key, raw)),
        payer: data.payer,
        amount: data.amount.toString(),
        status: dealStatusName(DealStatus.Funded),
        fundedLedger: raw.ledger,
        fundedAt: closedAt,
        updatedLedger: raw.ledger,
        updatedAt: closedAt,
      };
      state.deals[key] = deal;
      return { deal };
    }
    case "deal.released": {
      const data = parsed.data;
      if (existing !== undefined && existing.status !== "Funded") {
        return {
          rejection: `invalid transition for deal ${key}: released after status ${existing.status}`,
        };
      }
      const base = existing ?? newDeal(key, raw);
      const deal: DealRecord = {
        ...base,
        payee: data.payee,
        amount: base.amount ?? (data.net + data.fee).toString(),
        status: dealStatusName(DealStatus.Released),
        settlement: {
          kind: "released",
          ledger: raw.ledger,
          closedAt,
          net: data.net.toString(),
          fee: data.fee.toString(),
          amount: null,
          releasedToPayee: null,
        },
        updatedLedger: raw.ledger,
        updatedAt: closedAt,
      };
      state.deals[key] = deal;
      return { deal };
    }
    case "deal.refunded": {
      const data = parsed.data;
      if (existing !== undefined && existing.status !== "Funded") {
        return {
          rejection: `invalid transition for deal ${key}: refunded after status ${existing.status}`,
        };
      }
      const deal: DealRecord = {
        ...(existing ?? newDeal(key, raw)),
        payer: data.payer,
        amount: data.amount.toString(),
        status: dealStatusName(DealStatus.Refunded),
        settlement: {
          kind: "refunded",
          ledger: raw.ledger,
          closedAt,
          net: null,
          fee: null,
          amount: data.amount.toString(),
          releasedToPayee: null,
        },
        updatedLedger: raw.ledger,
        updatedAt: closedAt,
      };
      state.deals[key] = deal;
      return { deal };
    }
    case "deal.disputed": {
      const data = parsed.data;
      if (existing !== undefined && existing.status !== "Funded") {
        return {
          rejection: `invalid transition for deal ${key}: disputed after status ${existing.status}`,
        };
      }
      const deal: DealRecord = {
        ...(existing ?? newDeal(key, raw)),
        status: dealStatusName(DealStatus.Disputed),
        disputedBy: data.caller,
        disputedLedger: raw.ledger,
        disputedAt: closedAt,
        updatedLedger: raw.ledger,
        updatedAt: closedAt,
      };
      state.deals[key] = deal;
      return { deal };
    }
    case "deal.resolved": {
      const data = parsed.data;
      if (existing !== undefined && existing.status !== "Disputed") {
        return {
          rejection: `invalid transition for deal ${key}: resolved after status ${existing.status}`,
        };
      }
      const base = existing ?? newDeal(key, raw);
      const settledStatus = data.releasedToPayee
        ? dealStatusName(DealStatus.Released)
        : dealStatusName(DealStatus.Refunded);
      const deal: DealRecord = {
        ...base,
        status: settledStatus,
        amount: base.amount ?? (data.net + data.fee).toString(),
        settlement: {
          kind: data.releasedToPayee ? "released" : "refunded",
          ledger: raw.ledger,
          closedAt,
          net: data.net.toString(),
          fee: data.fee.toString(),
          amount: data.releasedToPayee ? null : data.net.toString(),
          releasedToPayee: data.releasedToPayee,
        },
        updatedLedger: raw.ledger,
        updatedAt: closedAt,
      };
      state.deals[key] = deal;
      return { deal };
    }
  }
}

/**
 * Decode and apply one contract event to `state` idempotently.
 *
 * The caller owns persistence: run this inside `RelayStore.transact` so the
 * state change and the cursor advance commit together.
 */
export function applyEvent(
  state: RelayState,
  raw: RawContractEvent,
  ctx: EventContext,
): ApplyResult {
  const processed = state.processedEvents[raw.id];
  if (processed !== undefined) {
    ctx.logger.debug("duplicate event skipped", {
      ...eventLogFields(raw, ctx),
      eventType: processed.eventType,
    });
    return { status: "duplicate", eventId: raw.id, eventType: processed.eventType };
  }
  const rejectedBefore = state.rejectedEvents[raw.id];
  if (rejectedBefore !== undefined) {
    ctx.logger.debug("previously rejected event skipped", {
      ...eventLogFields(raw, ctx),
      eventType: rejectedBefore.eventType,
      reason: rejectedBefore.reason,
    });
    return {
      status: "duplicate",
      eventId: raw.id,
      eventType: rejectedBefore.eventType,
    };
  }

  if (raw.contractId !== undefined && raw.contractId !== ctx.contractId) {
    return reject(
      state,
      raw,
      ctx,
      "unknown",
      `event contractId ${raw.contractId} does not match configured contract ${ctx.contractId}`,
    );
  }

  let parsed: ParsedContractEvent;
  try {
    parsed = parseContractEvent(raw);
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : `event could not be decoded: ${String(error)}`;
    const topics = (() => {
      try {
        return raw.topic.map((topic) => formatTopicValue(scValToNative(topic)));
      } catch {
        return undefined;
      }
    })();
    return reject(state, raw, ctx, "unknown", reason, topics === undefined ? undefined : { topics });
  }

  try {
    if (
      parsed.type === "init" ||
      parsed.type === "cfg.fee" ||
      parsed.type === "cfg.payout"
    ) {
      applyConfigEvent(state, raw, parsed);
    } else {
      const outcome = applyDealEvent(state, raw, parsed);
      if ("rejection" in outcome) {
        return reject(state, raw, ctx, parsed.type, outcome.rejection);
      }
    }
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : `event could not be applied: ${String(error)}`;
    return reject(state, raw, ctx, parsed.type, reason);
  }

  markApplied(state, raw, parsed.type);
  const dealId =
    parsed.type.startsWith("deal.") && "dealId" in parsed.data
      ? parsed.data.dealId.toString()
      : undefined;
  ctx.logger.info("contract event applied", {
    ...eventLogFields(raw, ctx),
    eventType: parsed.type,
    ...(dealId === undefined ? {} : { dealId }),
  });
  return { status: "applied", eventId: raw.id, eventType: parsed.type };
}
