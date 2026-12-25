/**
 * Startup configuration.
 *
 * `loadConfig` reads the environment exactly once and validates every value.
 * Any missing or malformed variable fails fast with a message that names the
 * variable. Other modules receive the validated `Config` object; they never
 * read `process.env`.
 */

import { resolve } from "node:path";

import { Networks, StrKey } from "@stellar/stellar-sdk";

import { LOG_LEVELS, type LogLevel } from "./logger.js";

export type StellarNetwork = "testnet" | "mainnet";

export interface Config {
  /** Target network. */
  readonly network: StellarNetwork;
  /** Soroban RPC endpoint URL. */
  readonly rpcUrl: string;
  /** Stellar network passphrase. */
  readonly networkPassphrase: string;
  /** Deployed Orinex escrow contract id. */
  readonly contractId: string;
  /** First ledger to read when no cursor is stored yet. */
  readonly startLedger: number;
  /** Delay between polling cycles. */
  readonly pollIntervalMs: number;
  /** Absolute path of the local JSON state file. */
  readonly statePath: string;
  /** Minimum log level. */
  readonly logLevel: LogLevel;
}

export const DEFAULT_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_STATE_PATH = "./data/relay-state.json";
export const DEFAULT_LOG_LEVEL: LogLevel = "info";

const MAX_POLL_INTERVAL_MS = 86_400_000;
const NETWORK_PASSPHRASE: Readonly<Record<StellarNetwork, string>> = {
  testnet: Networks.TESTNET,
  mainnet: Networks.PUBLIC,
};

/** Error thrown when one or more environment variables are invalid. */
export class ConfigError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`Invalid environment configuration:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

function read(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parseInteger(raw: string): number | undefined {
  if (!/^\d+$/.test(raw)) {
    return undefined;
  }
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

function isStellarNetwork(value: string): value is StellarNetwork {
  return value === "testnet" || value === "mainnet";
}

function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

/**
 * Validate the environment and return a frozen config.
 *
 * @throws ConfigError when a required variable is missing or any variable is
 *   malformed. The error lists every problem found in one pass.
 */
export function loadConfig(env: Readonly<Record<string, string | undefined>> = process.env): Config {
  const problems: string[] = [];

  const networkRaw = read(env, "STELLAR_NETWORK");
  let network: StellarNetwork | undefined;
  if (networkRaw === undefined) {
    problems.push("STELLAR_NETWORK is required (expected \"testnet\" or \"mainnet\")");
  } else if (!isStellarNetwork(networkRaw)) {
    problems.push(
      `STELLAR_NETWORK must be "testnet" or "mainnet" (got "${networkRaw}")`,
    );
  } else {
    network = networkRaw;
  }

  const rpcUrlRaw = read(env, "SOROBAN_RPC_URL");
  let rpcUrl: string | undefined;
  if (rpcUrlRaw === undefined) {
    problems.push("SOROBAN_RPC_URL is required (for example https://soroban-testnet.stellar.org)");
  } else {
    try {
      const parsed = new URL(rpcUrlRaw);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        problems.push(
          `SOROBAN_RPC_URL must be an http or https URL (got "${rpcUrlRaw}")`,
        );
      } else if (parsed.hostname === "") {
        problems.push(`SOROBAN_RPC_URL must include a host (got "${rpcUrlRaw}")`);
      } else {
        rpcUrl = rpcUrlRaw;
      }
    } catch {
      problems.push(`SOROBAN_RPC_URL is not a valid URL (got "${rpcUrlRaw}")`);
    }
  }

  const passphraseRaw = read(env, "NETWORK_PASSPHRASE");
  let networkPassphrase: string | undefined;
  if (passphraseRaw === undefined) {
    problems.push("NETWORK_PASSPHRASE is required");
  } else if (network !== undefined && passphraseRaw !== NETWORK_PASSPHRASE[network]) {
    problems.push(
      `NETWORK_PASSPHRASE does not match STELLAR_NETWORK "${network}" (expected "${NETWORK_PASSPHRASE[network]}")`,
    );
  } else {
    networkPassphrase = passphraseRaw;
  }

  const contractIdRaw = read(env, "CONTRACT_ID");
  let contractId: string | undefined;
  if (contractIdRaw === undefined) {
    problems.push("CONTRACT_ID is required (deployed Soroban contract id starting with C)");
  } else if (!StrKey.isValidContract(contractIdRaw)) {
    problems.push(`CONTRACT_ID is not a valid contract id (got "${contractIdRaw}")`);
  } else {
    contractId = contractIdRaw;
  }

  const startLedgerRaw = read(env, "START_LEDGER");
  let startLedger: number | undefined;
  if (startLedgerRaw === undefined) {
    problems.push("START_LEDGER is required (initial ledger sequence number)");
  } else {
    const parsed = parseInteger(startLedgerRaw);
    if (parsed === undefined || parsed < 1) {
      problems.push(
        `START_LEDGER must be a positive integer ledger sequence (got "${startLedgerRaw}")`,
      );
    } else {
      startLedger = parsed;
    }
  }

  const pollIntervalRaw = read(env, "POLL_INTERVAL_MS");
  let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  if (pollIntervalRaw !== undefined) {
    const parsed = parseInteger(pollIntervalRaw);
    if (parsed === undefined || parsed < 1 || parsed > MAX_POLL_INTERVAL_MS) {
      problems.push(
        `POLL_INTERVAL_MS must be an integer between 1 and ${MAX_POLL_INTERVAL_MS} (got "${pollIntervalRaw}")`,
      );
    } else {
      pollIntervalMs = parsed;
    }
  }

  const databaseRaw = read(env, "DATABASE_URL");
  const statePathInput = databaseRaw ?? DEFAULT_STATE_PATH;
  let statePath: string | undefined;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(statePathInput)) {
    problems.push(
      `DATABASE_URL must be a local file path for the state store (got "${statePathInput}"); remote database URLs are not supported`,
    );
  } else {
    statePath = resolve(statePathInput);
  }

  const logLevelRaw = read(env, "LOG_LEVEL");
  let logLevel: LogLevel = DEFAULT_LOG_LEVEL;
  if (logLevelRaw !== undefined) {
    if (!isLogLevel(logLevelRaw)) {
      problems.push(
        `LOG_LEVEL must be one of ${LOG_LEVELS.join(", ")} (got "${logLevelRaw}")`,
      );
    } else {
      logLevel = logLevelRaw;
    }
  }

  if (
    problems.length > 0 ||
    network === undefined ||
    rpcUrl === undefined ||
    networkPassphrase === undefined ||
    contractId === undefined ||
    startLedger === undefined ||
    statePath === undefined
  ) {
    throw new ConfigError(problems.length > 0 ? problems : ["configuration is incomplete"]);
  }

  return Object.freeze({
    network,
    rpcUrl,
    networkPassphrase,
    contractId,
    startLedger,
    pollIntervalMs,
    statePath,
    logLevel,
  });
}
