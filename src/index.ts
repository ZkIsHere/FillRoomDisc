import dotenv from 'dotenv';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigError, loadConfig, type LogLevel } from './config.js';
import { createLogger } from './logger.js';
import { parseCliArgs, runCli } from './cli.js';
import { BotInstance } from './bot/BotInstance.js';
import { describeError } from './bot/errors.js';

// Load a local .env file (if any) before config is read. dotenv does not
// override variables that are already set in the real environment, so
// explicitly exported values always win. No-op when .env is absent.
dotenv.config({ quiet: true });

/** Log levels accepted by pino/config. */
const LOG_LEVELS: readonly LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

/** Maximum time graceful shutdown may take before forcing process exit. */
const SHUTDOWN_TIMEOUT_MS = 10_000;

/**
 * Normalizes an optional log-level string, falling back to `info`.
 * @param value - CLI/config/env value.
 * @returns A valid {@link LogLevel}.
 */
function normalizeLogLevel(value: string | undefined): LogLevel {
  if (value === undefined) return 'info';
  const normalized = value.trim().toLowerCase();
  return LOG_LEVELS.includes(normalized as LogLevel) ? (normalized as LogLevel) : 'info';
}

/**
 * Production entrypoint for FillRoomDisc.
 *
 * - `--help`, `--check-config`, `--dry-run`: delegate to {@link runCli} and
 *   return its exit code without connecting to Discord.
 * - Otherwise: load config, start every bot concurrently, install signal and
 *   process-level crash handlers, and keep running while at least one bot is
 *   alive or retrying.
 *
 * The function is exported so tests can import the module without triggering a
 * runtime; direct execution is guarded at the bottom of this file.
 *
 * @param argv - CLI arguments (typically `process.argv.slice(2)`).
 * @param env - Environment variables for `${VAR}` expansion and defaults.
 * @returns Process exit code. In runtime mode this is 0 once startup completes;
 *          the process stays alive because bot clients/timers remain active.
 */
export async function main(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  let options;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    return 2;
  }

  // CLI-only modes never connect to Discord.
  if (options.help || options.checkConfig || options.dryRun) {
    return runCli(argv, env);
  }

  let config;
  try {
    config = loadConfig({ path: options.configPath, env });
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(error.format());
      return 1;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    return 1;
  }

  const rootLogger = createLogger({
    level: normalizeLogLevel(options.logLevel ?? env.LOG_LEVEL),
    base: { component: 'runtime' },
  });

  rootLogger.info(
    { botCount: config.bots.length, configPath: path.resolve(options.configPath) },
    'Starting FillRoomDisc voice runtime',
  );

  const entries = config.bots.map((botConfig) => {
    const logger = rootLogger.child({
      bot: botConfig.name,
      guildId: botConfig.guildId,
      voiceChannelId: botConfig.voiceChannelId,
    });
    logger.level = botConfig.logLevel;
    return {
      config: botConfig,
      logger,
      instance: new BotInstance(botConfig, { logger }),
    };
  });

  // Start all bots concurrently. A rejection must never prevent the others
  // from running; BotInstance.start() is designed not to reject.
  const startResults = await Promise.allSettled(entries.map((entry) => entry.instance.start()));
  startResults.forEach((result, index) => {
    const entry = entries[index];
    if (entry === undefined) return;
    if (result.status === 'rejected') {
      entry.logger.error(
        { error: describeError(result.reason) },
        'Bot start rejected unexpectedly; supervisor will keep retrying where possible',
      );
    }
    entry.logger.info({ status: entry.instance.getStatus() }, 'Bot start summary');
  });

  const statuses = entries.map((entry) => entry.instance.getStatus());
  const fatalCount = statuses.filter((status) => status === 'fatal').length;
  const aliveCount = statuses.filter((status) => status !== 'fatal' && status !== 'stopped').length;
  rootLogger.info(
    { total: entries.length, aliveCount, fatalCount },
    'Startup complete',
  );

  let shuttingDown = false;

  const stopAll = async (): Promise<void> => {
    await Promise.allSettled(entries.map((entry) => entry.instance.stop()));
  };

  const shutdown = async (reason: string, exitCode: number): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    rootLogger.info({ reason, exitCode }, 'Shutting down');
    const hardTimeout = new Promise<void>((resolve) => {
      setTimeout(resolve, SHUTDOWN_TIMEOUT_MS);
    });
    await Promise.race([stopAll(), hardTimeout]);
    rootLogger.info('Shutdown complete');
    process.exit(exitCode);
  };

  if (entries.length > 0 && fatalCount === entries.length) {
    rootLogger.error(
      { total: entries.length },
      'All configured bots are in a fatal state; exiting so a supervisor can restart or alert',
    );
    await shutdown('all-bots-fatal', 1);
    return 1;
  }

  const onSignal = (signal: NodeJS.Signals): void => {
    rootLogger.info({ signal }, 'Received shutdown signal');
    void shutdown(signal, 0);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  process.on('unhandledRejection', (reason: unknown) => {
    rootLogger.fatal({ error: describeError(reason) }, 'Unhandled promise rejection; shutting down');
    void shutdown('unhandledRejection', 1);
  });

  process.on('uncaughtException', (error: unknown) => {
    rootLogger.fatal({ error: describeError(error) }, 'Uncaught exception; shutting down');
    void shutdown('uncaughtException', 1);
  });

  return 0;
}

/**
 * Entrypoint when executed directly (`node dist/index.js` / `tsx src/index.ts`).
 */
const isDirectExecution = (() => {
  const argvPath = process.argv[1];
  if (!argvPath) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(argvPath)).href;
  } catch {
    return false;
  }
})();

if (isDirectExecution) {
  void main(process.argv.slice(2), process.env)
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error: unknown) => {
      console.error(`Fatal error: ${describeError(error)}`);
      process.exitCode = 1;
    });
}
