/**
 * Service entrypoint.
 *
 * Validates configuration, opens the state store and runs the poller until
 * `SIGINT` or `SIGTERM`. The in-flight page and cursor commit finish before
 * the process exits.
 */

import { ConfigError, loadConfig, type Config } from "./config.js";
import { createLogger } from "./logger.js";
import { Poller } from "./poller.js";
import { RelayStore } from "./store.js";

async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    const problems =
      error instanceof ConfigError
        ? error.problems
        : [error instanceof Error ? error.message : String(error)];
    process.stderr.write(
      `${JSON.stringify({
        level: "error",
        time: new Date().toISOString(),
        msg: "configuration invalid",
        problems,
      })}\n`,
    );
    process.exitCode = 1;
    return;
  }

  const logger = createLogger(config.logLevel, {
    base: { contractId: config.contractId },
  });

  let store: RelayStore;
  try {
    store = await RelayStore.open({ path: config.statePath, logger });
  } catch (error) {
    logger.error("failed to open state store", {
      path: config.statePath,
      error,
    });
    process.exitCode = 1;
    return;
  }

  const poller = new Poller({ config, logger, store });
  const controller = new AbortController();

  const onSignal = (signal: NodeJS.Signals): void => {
    if (controller.signal.aborted) {
      logger.warn("additional shutdown signal received; shutdown already in progress", {
        signal,
      });
      return;
    }
    logger.info("shutdown signal received", { signal });
    controller.abort();
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    await poller.run(controller.signal);
  } catch (error) {
    logger.error("poller stopped with an error", {
      ...store.getCursor(),
      error,
    });
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    try {
      await store.close();
    } catch (error) {
      logger.error("failed to flush state store during shutdown", {
        path: config.statePath,
        ...store.getCursor(),
        error,
      });
      process.exitCode = 1;
    }
  }

  logger.info("relay stopped", {
    ...store.getCursor(),
    exitCode: process.exitCode ?? 0,
  });
}

void main().catch((error: unknown) => {
  process.stderr.write(
    `${JSON.stringify({
      level: "error",
      time: new Date().toISOString(),
      msg: "relay crashed",
      error:
        error instanceof Error
          ? { name: error.name, message: error.message, stack: error.stack }
          : String(error),
    })}\n`,
  );
  process.exitCode = 1;
});
