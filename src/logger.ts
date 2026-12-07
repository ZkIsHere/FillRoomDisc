import pino, { type Logger } from 'pino';
import type { LogLevel } from './config.js';

/** Options for creating the application logger. */
export interface LoggerOptions {
  /** Minimum log level to emit. */
  level: LogLevel;
  /** Additional base fields included in every log record (e.g. bot name). */
  base?: Record<string, unknown>;
}

/**
 * Redaction paths for secrets that must never appear in logs.
 * Covers common token locations in config-shaped objects and child bindings.
 */
const REDACT_PATHS: string[] = ['token', '*.token', 'bots[*].token', '*.bots[*].token'];

/**
 * Creates a configured pino logger.
 *
 * The logger redacts token-like fields and includes ISO timestamps.
 * Use `logger.child({ ... })` to create per-bot/per-component child loggers.
 *
 * @param options - Logger configuration.
 * @returns A pino Logger instance.
 */
export function createLogger(options: LoggerOptions): Logger {
  return pino({
    level: options.level,
    // Include stable base fields; callers can pass bot name/context via `base`.
    base: options.base ?? {},
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: {
      paths: REDACT_PATHS,
      censor: '[REDACTED]',
    },
  });
}

export type { Logger } from 'pino';
