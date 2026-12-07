import dotenv from 'dotenv';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigError, loadConfig, maskToken, toSafeConfig } from './config.js';
import type { LogLevel, ResolvedConfig } from './config.js';

// Load a local .env file (if any) before config is read. dotenv does not
// override variables that are already set in the real environment, so
// explicitly exported values always win. No-op when .env is absent.
dotenv.config({ quiet: true });

/** Parsed command-line options for the FillRoomDisc CLI/bootstrap. */
export interface CliOptions {
  /** Path to the YAML config file. Defaults to "config/config.yaml". */
  configPath: string;
  /** When true, validate config and print a summary, then exit. */
  checkConfig: boolean;
  /** When true, load and print the fully resolved redacted config, then exit. */
  dryRun: boolean;
  /** Optional log-level override from the command line. */
  logLevel?: LogLevel;
  /** When true, print usage information. */
  help: boolean;
}

const VALID_LOG_LEVELS: readonly LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];

/**
 * Returns CLI usage text.
 * @returns Usage string.
 */
function usage(): string {
  return [
    'FillRoomDisc - keep Discord bots in voice channels 24/7',
    '',
    'Usage:',
    '  tsx src/cli.ts [options]',
    '  node dist/index.js [options]',
    '',
    'Options:',
    '  --config <path>        Path to YAML config (default: config/config.yaml)',
    '  --check-config         Validate config and print a redacted summary',
    '  --dry-run              Load config and print fully resolved redacted config',
    '  --log-level <level>    Override log level (trace|debug|info|warn|error|fatal)',
    '  --help                 Show this help message',
  ].join('\n');
}

/**
 * Parses CLI arguments into structured options.
 *
 * Supports `--config <path>` and `--config=<path>` forms (same for --log-level).
 *
 * @param argv - Argument vector to parse (typically process.argv.slice(2)).
 * @returns Parsed CLI options.
 * @throws {Error} When an argument is malformed or unknown.
 */
export function parseCliArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    configPath: 'config/config.yaml',
    checkConfig: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;

    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--check-config') {
      options.checkConfig = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }

    if (arg === '--config' || arg.startsWith('--config=')) {
      const value = arg === '--config' ? argv[++i] : arg.slice('--config='.length);
      if (value === undefined || value.trim() === '') {
        throw new Error('Missing value for --config. Usage: --config <path>');
      }
      options.configPath = value;
      continue;
    }

    if (arg === '--log-level' || arg.startsWith('--log-level=')) {
      const value = arg === '--log-level' ? argv[++i] : arg.slice('--log-level='.length);
      if (value === undefined || value.trim() === '') {
        throw new Error('Missing value for --log-level. Usage: --log-level <level>');
      }
      const normalized = value.trim().toLowerCase();
      if (!VALID_LOG_LEVELS.includes(normalized as LogLevel)) {
        throw new Error(
          `Invalid --log-level "${value}". Expected one of: ${VALID_LOG_LEVELS.join(', ')}`,
        );
      }
      options.logLevel = normalized as LogLevel;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  return options;
}

/**
 * Formats a per-bot summary table for human-readable CLI output.
 * Tokens are always redacted.
 *
 * @param config - Resolved config to summarize.
 * @returns Formatted table string.
 */
function formatBotTable(config: ResolvedConfig): string {
  const headers = ['Name', 'Guild ID', 'Voice Channel', 'Mute', 'Deaf', 'Log Level', 'Token'] as const;
  const rows = config.bots.map((bot) => [
    bot.name,
    bot.guildId,
    bot.voiceChannelId,
    String(bot.isMuted),
    String(bot.isDeaf),
    bot.logLevel,
    maskToken(bot.token),
  ]);

  const widths = headers.map((header, colIndex) => {
    const cellWidths = rows.map((row) => (row[colIndex] ?? '').length);
    return Math.max(header.length, ...cellWidths);
  });

  const formatRow = (cells: readonly string[]): string =>
    cells.map((cell, index) => cell.padEnd(widths[index] ?? cell.length)).join('  ');

  const separator = widths.map((width) => '-'.repeat(width)).join('  ');
  return [formatRow(headers), separator, ...rows.map((row) => formatRow(row))].join('\n');
}

/**
 * Prints a human-readable, redacted summary of the resolved config to stdout.
 *
 * @param config - Resolved config to display.
 */
export function printSafeConfig(config: ResolvedConfig): void {
  console.log(`Bots: ${config.bots.length}`);
  console.log(formatBotTable(config.bots.length > 0 ? config : { bots: [] }));
}

/**
 * Prints the fully resolved config as redacted JSON to stdout.
 * @param config - Resolved config.
 */
function printResolvedConfigJson(config: ResolvedConfig): void {
  console.log(JSON.stringify(toSafeConfig(config), null, 2));
}

/**
 * Runs the CLI command and returns a process exit code.
 *
 * This function never calls process.exit(); the caller decides how to exit.
 *
 * @param argv - CLI arguments (typically process.argv.slice(2)).
 * @param env - Environment variables used for ${VAR} config expansion.
 * @returns Exit code (0 success, 1 config/validation error, 2 usage/argument error).
 */
export async function runCli(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let options: CliOptions;
  try {
    options = parseCliArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error: ${message}`);
    console.error('');
    console.error(usage());
    return 2;
  }

  if (options.help) {
    console.log(usage());
    return 0;
  }

  if (options.checkConfig || options.dryRun) {
    try {
      const config = loadConfig({ path: options.configPath, env });
      if (options.checkConfig) {
        console.log(`Config OK: ${config.bots.length} bot(s)`);
        console.log('');
        printSafeConfig(config);
      }
      if (options.dryRun) {
        if (options.checkConfig) {
          console.log('');
          console.log('Resolved config (redacted):');
        }
        printResolvedConfigJson(config);
      }
      return 0;
    } catch (error) {
      if (error instanceof ConfigError) {
        console.error(error.format());
        return 1;
      }
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Error: ${message}`);
      return 1;
    }
  }

  // No explicit command mode: print usage hint and exit with code 2.
  console.log(usage());
  return 2;
}

/**
 * Entrypoint when executed directly as a script.
 */
async function main(): Promise<void> {
  const exitCode = await runCli(process.argv.slice(2), process.env);
  process.exitCode = exitCode;
}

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
  void main();
}
