import { isAbsolute, resolve } from "node:path";

import { Networks } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";

import {
  ConfigError,
  DEFAULT_LOG_LEVEL,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_STATE_PATH,
  loadConfig,
} from "../src/config.js";

const CONTRACT_ID = "CA43UELWFPN2YF2H77XIVCWR7KMBG66VHMKOOHO2YMD4Q5ODDGDRABZV";

type Env = Record<string, string | undefined>;

function validEnv(overrides: Env = {}): Env {
  return {
    STELLAR_NETWORK: "testnet",
    SOROBAN_RPC_URL: "https://rpc.example.invalid",
    NETWORK_PASSPHRASE: Networks.TESTNET,
    CONTRACT_ID,
    START_LEDGER: "12345",
    ...overrides,
  };
}

function without(env: Env, name: string): Env {
  const copy = { ...env };
  delete copy[name];
  return copy;
}

function configError(env: Env): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("loadConfig should have thrown ConfigError");
}

function expectProblem(env: Env, pattern: RegExp): ConfigError {
  const error = configError(env);
  expect(error.problems.join("\n")).toMatch(pattern);
  expect(error.message).toMatch(pattern);
  return error;
}

describe("loadConfig successful parsing", () => {
  it("parses a valid testnet environment and applies the defaults", () => {
    const config = loadConfig(validEnv());

    expect(config).toEqual({
      network: "testnet",
      rpcUrl: "https://rpc.example.invalid",
      networkPassphrase: Networks.TESTNET,
      contractId: CONTRACT_ID,
      startLedger: 12345,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      statePath: resolve(DEFAULT_STATE_PATH),
      logLevel: DEFAULT_LOG_LEVEL,
    });
    expect(DEFAULT_POLL_INTERVAL_MS).toBe(5_000);
    expect(DEFAULT_STATE_PATH).toBe("./data/relay-state.json");
    expect(DEFAULT_LOG_LEVEL).toBe("info");
    expect(isAbsolute(config.statePath)).toBe(true);
    expect(Object.isFrozen(config)).toBe(true);
  });

  it("parses a valid mainnet environment with every optional value set", () => {
    const config = loadConfig(
      validEnv({
        STELLAR_NETWORK: "mainnet",
        SOROBAN_RPC_URL: "http://localhost:8000/rpc",
        NETWORK_PASSPHRASE: Networks.PUBLIC,
        START_LEDGER: "1",
        POLL_INTERVAL_MS: "2500",
        DATABASE_URL: "state/custom.json",
        LOG_LEVEL: "debug",
      }),
    );

    expect(config).toEqual({
      network: "mainnet",
      rpcUrl: "http://localhost:8000/rpc",
      networkPassphrase: Networks.PUBLIC,
      contractId: CONTRACT_ID,
      startLedger: 1,
      pollIntervalMs: 2500,
      statePath: resolve("state/custom.json"),
      logLevel: "debug",
    });
  });

  it("trims surrounding whitespace from values", () => {
    const config = loadConfig(
      validEnv({
        STELLAR_NETWORK: "  testnet  ",
        SOROBAN_RPC_URL: "  https://rpc.example.invalid  ",
        NETWORK_PASSPHRASE: `  ${Networks.TESTNET}  `,
        CONTRACT_ID: `  ${CONTRACT_ID}  `,
        START_LEDGER: "  00042  ",
        POLL_INTERVAL_MS: "  1000  ",
        DATABASE_URL: "  state/trimmed.json  ",
        LOG_LEVEL: "  warn  ",
      }),
    );

    expect(config.network).toBe("testnet");
    expect(config.rpcUrl).toBe("https://rpc.example.invalid");
    expect(config.networkPassphrase).toBe(Networks.TESTNET);
    expect(config.contractId).toBe(CONTRACT_ID);
    expect(config.startLedger).toBe(42);
    expect(config.pollIntervalMs).toBe(1000);
    expect(config.statePath).toBe(resolve("state/trimmed.json"));
    expect(config.logLevel).toBe("warn");
  });

  it("treats blank optional values as unset and uses the defaults", () => {
    const config = loadConfig(
      validEnv({
        POLL_INTERVAL_MS: "   ",
        DATABASE_URL: "",
        LOG_LEVEL: " ",
      }),
    );

    expect(config.pollIntervalMs).toBe(DEFAULT_POLL_INTERVAL_MS);
    expect(config.statePath).toBe(resolve(DEFAULT_STATE_PATH));
    expect(config.logLevel).toBe(DEFAULT_LOG_LEVEL);
  });

  it("accepts every supported log level", () => {
    for (const level of ["debug", "info", "warn", "error"] as const) {
      expect(loadConfig(validEnv({ LOG_LEVEL: level })).logLevel).toBe(level);
    }
  });

  it("accepts the poll interval bounds", () => {
    expect(loadConfig(validEnv({ POLL_INTERVAL_MS: "1" })).pollIntervalMs).toBe(1);
    expect(
      loadConfig(validEnv({ POLL_INTERVAL_MS: "86400000" })).pollIntervalMs,
    ).toBe(86_400_000);
  });

  it("resolves relative, parent and absolute state paths", () => {
    expect(
      loadConfig(validEnv({ DATABASE_URL: "./data/../state.json" })).statePath,
    ).toBe(resolve("state.json"));
    expect(
      loadConfig(validEnv({ DATABASE_URL: "../outside/state.json" })).statePath,
    ).toBe(resolve("../outside/state.json"));

    const absolute = resolve("absolute", "state.json");
    expect(loadConfig(validEnv({ DATABASE_URL: absolute })).statePath).toBe(
      absolute,
    );
  });
});

describe("loadConfig required variables", () => {
  it.each([
    "STELLAR_NETWORK",
    "SOROBAN_RPC_URL",
    "NETWORK_PASSPHRASE",
    "CONTRACT_ID",
    "START_LEDGER",
  ])("reports %s when it is missing", (name) => {
    const error = expectProblem(
      without(validEnv(), name),
      new RegExp(`${name} is required`),
    );
    expect(error.problems).toHaveLength(1);
  });

  it.each([
    "STELLAR_NETWORK",
    "SOROBAN_RPC_URL",
    "NETWORK_PASSPHRASE",
    "CONTRACT_ID",
    "START_LEDGER",
  ])("reports %s when it is blank", (name) => {
    const error = expectProblem(
      validEnv({ [name]: "   " }),
      new RegExp(`${name} is required`),
    );
    expect(error.problems).toHaveLength(1);
  });

  it("reports every missing required variable in one pass", () => {
    const error = configError({});

    expect(error.name).toBe("ConfigError");
    expect(error.problems).toHaveLength(5);
    for (const name of [
      "STELLAR_NETWORK",
      "SOROBAN_RPC_URL",
      "NETWORK_PASSPHRASE",
      "CONTRACT_ID",
      "START_LEDGER",
    ]) {
      expect(error.message).toContain(`${name} is required`);
    }
    expect(error.message).toContain("Invalid environment configuration:");
  });
});

describe("loadConfig network and passphrase validation", () => {
  it.each(["devnet", "TESTNET", "Testnet", "public"])(
    "rejects the unsupported network %s",
    (network) => {
      const error = expectProblem(
        validEnv({ STELLAR_NETWORK: network }),
        /STELLAR_NETWORK must be "testnet" or "mainnet"/,
      );
      expect(error.problems).toHaveLength(1);
    },
  );

  it("rejects the mainnet passphrase on testnet", () => {
    expectProblem(
      validEnv({ NETWORK_PASSPHRASE: Networks.PUBLIC }),
      /NETWORK_PASSPHRASE does not match STELLAR_NETWORK "testnet"/,
    );
  });

  it("rejects the testnet passphrase on mainnet", () => {
    expectProblem(
      validEnv({
        STELLAR_NETWORK: "mainnet",
        NETWORK_PASSPHRASE: Networks.TESTNET,
      }),
      /NETWORK_PASSPHRASE does not match STELLAR_NETWORK "mainnet"/,
    );
  });

  it("rejects an unknown passphrase for a known network", () => {
    expectProblem(
      validEnv({ NETWORK_PASSPHRASE: "Some Other Network" }),
      /NETWORK_PASSPHRASE does not match/,
    );
  });
});

describe("loadConfig RPC URL validation", () => {
  it.each(["not a url", "rpc.example.invalid", "https://", "//rpc.example.invalid"])(
    "rejects the malformed RPC URL %s",
    (url) => {
      expectProblem(
        validEnv({ SOROBAN_RPC_URL: url }),
        /SOROBAN_RPC_URL is not a valid URL/,
      );
    },
  );

  it.each([
    "ftp://rpc.example.invalid",
    "ws://rpc.example.invalid",
    "wss://rpc.example.invalid",
  ])("rejects the non HTTP RPC URL %s", (url) => {
    expectProblem(
      validEnv({ SOROBAN_RPC_URL: url }),
      /SOROBAN_RPC_URL must be an http or https URL/,
    );
  });

  it("rejects an HTTP URL without a host", () => {
    expectProblem(
      validEnv({ SOROBAN_RPC_URL: "https://" }),
      /SOROBAN_RPC_URL is not a valid URL/,
    );
  });

  it("accepts HTTP and HTTPS URLs with paths and ports", () => {
    expect(
      loadConfig(validEnv({ SOROBAN_RPC_URL: "http://127.0.0.1:8000" })).rpcUrl,
    ).toBe("http://127.0.0.1:8000");
    expect(
      loadConfig(
        validEnv({ SOROBAN_RPC_URL: "https://rpc.example.invalid:443/soroban" }),
      ).rpcUrl,
    ).toBe("https://rpc.example.invalid:443/soroban");
  });
});

describe("loadConfig contract id validation", () => {
  it.each([
    "not-a-contract",
    "C123",
    CONTRACT_ID.toLowerCase(),
    `${CONTRACT_ID.slice(0, -1)}A`,
    "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  ])("rejects the invalid contract id %s", (contractId) => {
    expectProblem(
      validEnv({ CONTRACT_ID: contractId }),
      /CONTRACT_ID is not a valid contract id/,
    );
  });
});

describe("loadConfig integer validation", () => {
  it.each(["0", "-1", "1.5", "1e3", "abc", "12a", "+12", "9007199254740992"])(
    "rejects the invalid START_LEDGER value %s",
    (value) => {
      expectProblem(
        validEnv({ START_LEDGER: value }),
        /START_LEDGER must be a positive integer/,
      );
    },
  );

  it("accepts the largest safe integer as START_LEDGER", () => {
    expect(
      loadConfig(validEnv({ START_LEDGER: "9007199254740991" })).startLedger,
    ).toBe(Number.MAX_SAFE_INTEGER);
  });

  it.each([
    "0",
    "-1000",
    "86400001",
    "1.5",
    "1e3",
    "abc",
    "9007199254740992",
  ])("rejects the invalid POLL_INTERVAL_MS value %s", (value) => {
    expectProblem(
      validEnv({ POLL_INTERVAL_MS: value }),
      /POLL_INTERVAL_MS must be an integer between 1 and 86400000/,
    );
  });
});

describe("loadConfig state path validation", () => {
  it.each([
    "postgres://db.example.invalid/relay",
    "postgresql://db.example.invalid/relay",
    "mysql://db.example.invalid/relay",
    "mongodb://db.example.invalid/relay",
    "https://db.example.invalid/relay",
    "redis://cache.example.invalid/0",
  ])("rejects the remote DATABASE_URL %s", (url) => {
    expectProblem(
      validEnv({ DATABASE_URL: url }),
      /DATABASE_URL must be a local file path.*remote database URLs are not supported/,
    );
  });

  it("accepts a local path that contains a colon without a scheme separator", () => {
    expect(
      loadConfig(validEnv({ DATABASE_URL: "state:relay.json" })).statePath,
    ).toBe(resolve("state:relay.json"));
  });
});

describe("loadConfig log level validation", () => {
  it.each(["trace", "INFO", "Info", "warning", "fatal"])(
    "rejects the invalid LOG_LEVEL value %s",
    (level) => {
      expectProblem(
        validEnv({ LOG_LEVEL: level }),
        /LOG_LEVEL must be one of debug, info, warn, error/,
      );
    },
  );
});

describe("loadConfig problem reporting", () => {
  it("reports every invalid value in one pass and names each variable", () => {
    const error = configError(
      validEnv({
        STELLAR_NETWORK: "devnet",
        SOROBAN_RPC_URL: "not a url",
        CONTRACT_ID: "invalid",
        START_LEDGER: "0",
        POLL_INTERVAL_MS: "0",
        DATABASE_URL: "postgres://db.example.invalid/relay",
        LOG_LEVEL: "trace",
      }),
    );

    expect(error.problems).toHaveLength(7);
    for (const name of [
      "STELLAR_NETWORK",
      "SOROBAN_RPC_URL",
      "CONTRACT_ID",
      "START_LEDGER",
      "POLL_INTERVAL_MS",
      "DATABASE_URL",
      "LOG_LEVEL",
    ]) {
      expect(error.message).toContain(name);
    }
  });

  it("keeps the problems list on the thrown ConfigError", () => {
    const error = configError(validEnv({ LOG_LEVEL: "trace" }));

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ConfigError");
    expect(error.problems).toEqual([
      'LOG_LEVEL must be one of debug, info, warn, error (got "trace")',
    ]);
  });
});
