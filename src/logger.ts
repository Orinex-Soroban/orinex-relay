/**
 * Structured JSON logger.
 *
 * Every record carries a timestamp, level, message and any caller fields. The
 * relay passes `ledger`, `txHash`, `contractId` and `eventType` on the records
 * where those values exist.
 */

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

const PRIORITY: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/** Context fields that the relay includes wherever they apply. */
export interface LogFields {
  ledger?: number;
  txHash?: string;
  contractId?: string;
  eventType?: string;
  [key: string]: unknown;
}

export interface LogRecord extends LogFields {
  level: LogLevel;
  time: string;
  msg: string;
}

/** Destination for a serialized log line. */
export type LogSink = (line: string, level: LogLevel) => void;

export interface LoggerOptions {
  /** Minimum level written by this logger. */
  level: LogLevel;
  /** Default sink. Writes below `warn` to stdout and `warn`/`error` to stderr. */
  sink?: LogSink;
  /** Clock override, mostly for tests. */
  now?: () => string;
  /** Fields merged into every record written by this logger. */
  base?: LogFields;
}

function defaultSink(line: string, level: LogLevel): void {
  if (level === "warn" || level === "error") {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}

function normalize(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      stack: value.stack,
      cause: value.cause === undefined ? undefined : normalize(value.cause, seen),
    };
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => normalize(item, seen));
  }
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    output[key] = normalize(item, seen);
  }
  return output;
}

function serialize(record: LogRecord): string {
  try {
    return JSON.stringify(record, (_key, value: unknown) =>
      normalize(value, new WeakSet<object>()),
    );
  } catch {
    // Never let logging take the service down.
    return JSON.stringify({
      level: record.level,
      time: record.time,
      msg: record.msg,
      serializationError: true,
    });
  }
}

export class Logger {
  private readonly level: LogLevel;
  private readonly threshold: number;
  private readonly sink: LogSink;
  private readonly clock: () => string;
  private readonly base: LogFields;

  constructor(options: LoggerOptions) {
    this.level = options.level;
    this.threshold = PRIORITY[options.level];
    this.sink = options.sink ?? defaultSink;
    this.clock = options.now ?? (() => new Date().toISOString());
    this.base = options.base ?? {};
  }

  /** Create a logger that adds `fields` to every record it writes. */
  child(fields: LogFields): Logger {
    return new Logger({
      level: this.level,
      sink: this.sink,
      now: this.clock,
      base: { ...this.base, ...fields },
    });
  }

  debug(msg: string, fields?: LogFields): void {
    this.log("debug", msg, fields);
  }

  info(msg: string, fields?: LogFields): void {
    this.log("info", msg, fields);
  }

  warn(msg: string, fields?: LogFields): void {
    this.log("warn", msg, fields);
  }

  error(msg: string, fields?: LogFields): void {
    this.log("error", msg, fields);
  }

  log(level: LogLevel, msg: string, fields?: LogFields): void {
    if (PRIORITY[level] < this.threshold) {
      return;
    }
    const record: LogRecord = {
      ...this.base,
      ...fields,
      level,
      time: this.clock(),
      msg,
    };
    this.sink(serialize(record), level);
  }
}

export function createLogger(level: LogLevel, options?: Omit<LoggerOptions, "level">): Logger {
  return new Logger({ level, ...options });
}
