import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml, YAMLParseError } from 'yaml';

/** Supported pino log levels for bot/runtime logging. */
export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/** Reconnect/backoff settings for a single bot. */
export interface ReconnectConfig {
  /** Base delay in milliseconds for the first reconnect attempt. */
  baseDelayMs: number;
  /** Maximum delay cap in milliseconds for reconnect backoff. */
  maxDelayMs: number;
  /** Maximum reconnect attempts; 0 means unlimited retries. */
  maxAttempts: number;
  /** How long a stable connection must last before backoff resets (ms). */
  stableResetMs: number;
}

/** Keep-alive behavior settings for a single bot. */
export interface KeepAliveConfig {
  /** Whether the voice keep-alive loop is enabled. */
  enabled: boolean;
}

/** Fully resolved, runtime-ready configuration for a single bot. */
export interface ResolvedBotConfig {
  /** Human-friendly bot name used in logs and diagnostics. */
  name: string;
  /** Discord bot token. Never log this value. */
  token: string;
  /** Whether the bot should self-mute after joining voice. */
  isMuted: boolean;
  /** Whether the bot should self-deafen after joining voice. */
  isDeaf: boolean;
  /** Target guild (server) snowflake ID. */
  guildId: string;
  /** Target voice channel snowflake ID. */
  voiceChannelId: string;
  /** Reconnect/backoff settings. */
  reconnect: ReconnectConfig;
  /** Keep-alive settings. */
  keepAlive: KeepAliveConfig;
  /** Watchdog poll interval in milliseconds. */
  watchdogIntervalMs: number;
  /** Effective log level for this bot/runtime. */
  logLevel: LogLevel;
}

/** Fully resolved configuration for the whole process. */
export interface ResolvedConfig {
  /** Resolved bot configurations. Never empty when loaded successfully. */
  bots: ResolvedBotConfig[];
}

/** A single configuration validation issue with a path and human message. */
export interface ConfigIssue {
  /** Dot/bracket path to the offending config value (e.g. "bots[0].guild_id"). */
  path: string;
  /** Human-readable description of the problem. */
  message: string;
}

/**
 * Error thrown when configuration loading or validation fails.
 * Contains all discovered issues so callers can report them at once.
 */
export class ConfigError extends Error {
  /** All validation/loading issues discovered for the config. */
  readonly issues: ConfigIssue[];

  /**
   * Creates a ConfigError from one or more issues.
   * @param issues - The collected configuration issues. Must not be empty.
   */
  constructor(issues: ConfigIssue[]) {
    const message = formatIssues(issues);
    super(message);
    this.name = 'ConfigError';
    this.issues = issues;
  }

  /**
   * Formats all issues as a human-readable multi-line string.
   * @returns A formatted string listing every issue.
   */
  format(): string {
    return formatIssues(this.issues);
  }
}

/** Options for {@link loadConfig}. */
export interface LoadConfigOptions {
  /** Path to the YAML config file. */
  path: string;
  /** Environment variables used for ${VAR} expansion. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
}

const LOG_LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
const SNOWFLAKE_RE = /^\d{17,20}$/;
const ENV_VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const PLACEHOLDER_TOKENS = new Set([
  'your_token_here',
  'your-discord-bot-token',
  'your-discord-bot-token-1',
  'your-discord-bot-token-2',
  'changeme',
  'replace_me',
  'replace-me',
  '<token>',
  'example',
  'token_here',
]);

/** Default reconnect settings (milliseconds / attempts). */
const DEFAULT_RECONNECT: ReconnectConfig = {
  baseDelayMs: 1000,
  maxDelayMs: 60_000,
  maxAttempts: 0,
  stableResetMs: 60_000,
};

/** Default keep-alive settings. */
const DEFAULT_KEEP_ALIVE: KeepAliveConfig = {
  enabled: true,
};

const TOP_LEVEL_KEYS = new Set(['global', 'bots']);
const GLOBAL_KEYS = new Set([
  'is_muted',
  'is_deaf',
  'guild_id',
  'voice_channel',
  'reconnect',
  'keep_alive',
  'watchdog_interval_ms',
  'log_level',
]);
const BOT_KEYS = new Set(['name', 'token', ...GLOBAL_KEYS]);
const RECONNECT_KEYS = new Set(['base_delay_ms', 'max_delay_ms', 'max_attempts', 'stable_reset_ms']);
const KEEP_ALIVE_KEYS = new Set(['enabled']);

/**
 * Formats config issues into a stable, readable multi-line message.
 * @param issues - Issues to format.
 * @returns Formatted message.
 */
function formatIssues(issues: ConfigIssue[]): string {
  const header = `Configuration validation failed with ${issues.length} issue(s):`;
  const lines = issues.map((issue, index) => `${index + 1}. ${issue.path}: ${issue.message}`);
  return [header, ...lines].join('\n');
}

/**
 * Type guard for plain object records.
 * @param value - Unknown value.
 * @returns True when value is a non-null, non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks whether a value is an integer number (not NaN/Infinity).
 * @param value - Unknown value.
 * @returns True for integer numbers.
 */
function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value);
}

/**
 * Expands ${ENV_VAR} placeholders in all string values within a config structure.
 * Missing environment variables are recorded as issues and the placeholder is left intact.
 * @param value - Raw parsed YAML value.
 * @param env - Environment variable source.
 * @param configPath - Dotted/bracket path for issue reporting.
 * @param issues - Mutable issue collector.
 * @returns The value with environment variables expanded.
 */
function expandEnv(
  value: unknown,
  env: NodeJS.ProcessEnv,
  configPath: string,
  issues: ConfigIssue[],
): unknown {
  if (typeof value === 'string') {
    return value.replace(ENV_VAR_RE, (match, varName: string) => {
      const replacement = env[varName];
      if (replacement === undefined) {
        issues.push({
          path: configPath,
          message: `Missing environment variable "${varName}" referenced as ${match}. Define it in the environment or .env before loading this config.`,
        });
        return match;
      }
      return replacement;
    });
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => expandEnv(item, env, `${configPath}[${index}]`, issues));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const childPath = configPath ? `${configPath}.${key}` : key;
      out[key] = expandEnv(child, env, childPath, issues);
    }
    return out;
  }
  return value;
}

/**
 * Collects unknown-key issues for a plain object.
 * @param value - Object to inspect.
 * @param allowed - Allowed key set.
 * @param configPath - Path for issue reporting.
 * @param issues - Mutable issue collector.
 */
function collectUnknownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  configPath: string,
  issues: ConfigIssue[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      const allowedList = [...allowed].sort().join(', ');
      issues.push({
        path: configPath ? `${configPath}.${key}` : key,
        message: `Unknown key "${key}". Allowed keys: ${allowedList}.`,
      });
    }
  }
}

/**
 * Reads an optional boolean field.
 * @param obj - Source object.
 * @param key - Field key.
 * @param configPath - Path for issues.
 * @param issues - Mutable issue collector.
 * @returns The boolean value or undefined when absent/invalid.
 */
function readOptionalBoolean(
  obj: Record<string, unknown>,
  key: string,
  configPath: string,
  issues: ConfigIssue[],
): boolean | undefined {
  if (!(key in obj)) return undefined;
  const value = obj[key];
  if (typeof value !== 'boolean') {
    issues.push({ path: `${configPath}.${key}`, message: `Expected a boolean, got ${describeType(value)}.` });
    return undefined;
  }
  return value;
}

/**
 * Reads an optional string field, trimming surrounding whitespace.
 * @param obj - Source object.
 * @param key - Field key.
 * @param configPath - Path for issues.
 * @param issues - Mutable issue collector.
 * @returns Trimmed string or undefined when absent/invalid.
 */
function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
  configPath: string,
  issues: ConfigIssue[],
): string | undefined {
  if (!(key in obj)) return undefined;
  const value = obj[key];
  if (typeof value !== 'string') {
    issues.push({ path: `${configPath}.${key}`, message: `Expected a string, got ${describeType(value)}.` });
    return undefined;
  }
  return value.trim();
}

/**
 * Reads an optional integer field and validates it against a minimum.
 * @param obj - Source object.
 * @param key - Field key.
 * @param configPath - Path for issues.
 * @param issues - Mutable issue collector.
 * @param options - Integer constraints.
 * @returns The integer or undefined when absent/invalid.
 */
function readOptionalInteger(
  obj: Record<string, unknown>,
  key: string,
  configPath: string,
  issues: ConfigIssue[],
  options: { min?: number; minExclusive?: number },
): number | undefined {
  if (!(key in obj)) return undefined;
  const value = obj[key];
  if (!isInteger(value)) {
    issues.push({ path: `${configPath}.${key}`, message: `Expected an integer number, got ${describeType(value)}.` });
    return undefined;
  }
  if (options.min !== undefined && value < options.min) {
    issues.push({ path: `${configPath}.${key}`, message: `Expected an integer >= ${options.min}, got ${value}.` });
    return undefined;
  }
  if (options.minExclusive !== undefined && value <= options.minExclusive) {
    issues.push({ path: `${configPath}.${key}`, message: `Expected an integer > ${options.minExclusive}, got ${value}.` });
    return undefined;
  }
  return value;
}

/**
 * Returns a human-readable type description for error messages.
 * @param value - Value to describe.
 * @returns Type description.
 */
function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (!Number.isFinite(value)) return 'a non-finite number';
    if (!Number.isInteger(value)) return 'a non-integer number';
    return `number (${value})`;
  }
  if (typeof value === 'string') return `string (${JSON.stringify(value)})`;
  if (isRecord(value)) return 'an object';
  return typeof value;
}

/**
 * Validates and normalizes a snowflake ID field.
 * Accepts only quoted strings matching Discord snowflake format (17-20 digits).
 * Numeric values produce a helpful quoting hint.
 * @param obj - Source object.
 * @param key - Field key.
 * @param configPath - Path for issues.
 * @param issues - Mutable issue collector.
 * @returns The validated snowflake string or undefined when absent/invalid.
 */
function readOptionalSnowflake(
  obj: Record<string, unknown>,
  key: string,
  configPath: string,
  issues: ConfigIssue[],
): string | undefined {
  if (!(key in obj)) return undefined;
  const value = obj[key];
  if (typeof value === 'number') {
    issues.push({
      path: `${configPath}.${key}`,
      message:
        `Discord IDs must be quoted strings to avoid precision loss. Got numeric value ${String(value)}; ` +
        `change it to "${String(value)}" (quoted) in YAML.`,
    });
    return undefined;
  }
  if (typeof value !== 'string') {
    issues.push({
      path: `${configPath}.${key}`,
      message: `Expected a snowflake string (17-20 digits), got ${describeType(value)}.`,
    });
    return undefined;
  }
  const trimmed = value.trim();
  if (!SNOWFLAKE_RE.test(trimmed)) {
    issues.push({
      path: `${configPath}.${key}`,
      message: `Expected a Discord snowflake string matching /^\\d{17,20}$/, got ${JSON.stringify(value)}.`,
    });
    return undefined;
  }
  return trimmed;
}

/**
 * Reads and validates the nested reconnect config object.
 * @param value - Raw reconnect value.
 * @param configPath - Path for issues.
 * @param issues - Mutable issue collector.
 * @returns Partial reconnect config with only valid provided fields.
 */
function readReconnect(
  value: unknown,
  configPath: string,
  issues: ConfigIssue[],
): Partial<ReconnectConfig> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    issues.push({ path: configPath, message: `Expected an object, got ${describeType(value)}.` });
    return {};
  }
  collectUnknownKeys(value, RECONNECT_KEYS, configPath, issues);
  const baseDelayMs = readOptionalInteger(value, 'base_delay_ms', configPath, issues, { minExclusive: 0 });
  const maxDelayMs = readOptionalInteger(value, 'max_delay_ms', configPath, issues, { minExclusive: 0 });
  const maxAttempts = readOptionalInteger(value, 'max_attempts', configPath, issues, { min: 0 });
  const stableResetMs = readOptionalInteger(value, 'stable_reset_ms', configPath, issues, { minExclusive: 0 });

  const out: Partial<ReconnectConfig> = {};
  if (baseDelayMs !== undefined) out.baseDelayMs = baseDelayMs;
  if (maxDelayMs !== undefined) out.maxDelayMs = maxDelayMs;
  if (maxAttempts !== undefined) out.maxAttempts = maxAttempts;
  if (stableResetMs !== undefined) out.stableResetMs = stableResetMs;
  return out;
}

/**
 * Reads and validates the nested keep_alive config object.
 * @param value - Raw keep_alive value.
 * @param configPath - Path for issues.
 * @param issues - Mutable issue collector.
 * @returns Partial keep-alive config with only valid provided fields.
 */
function readKeepAlive(
  value: unknown,
  configPath: string,
  issues: ConfigIssue[],
): Partial<KeepAliveConfig> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    issues.push({ path: configPath, message: `Expected an object, got ${describeType(value)}.` });
    return {};
  }
  collectUnknownKeys(value, KEEP_ALIVE_KEYS, configPath, issues);
  const enabled = readOptionalBoolean(value, 'enabled', configPath, issues);
  const out: Partial<KeepAliveConfig> = {};
  if (enabled !== undefined) out.enabled = enabled;
  return out;
}

/**
 * Reads and validates a log level field.
 * @param value - Raw value.
 * @param configPath - Path for issues.
 * @param issues - Mutable issue collector.
 * @returns A valid log level or undefined.
 */
function readOptionalLogLevel(
  obj: Record<string, unknown>,
  key: string,
  configPath: string,
  issues: ConfigIssue[],
): LogLevel | undefined {
  if (!(key in obj)) return undefined;
  const value = obj[key];
  if (typeof value !== 'string') {
    issues.push({ path: `${configPath}.${key}`, message: `Expected one of ${LOG_LEVELS.join(', ')}, got ${describeType(value)}.` });
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (!LOG_LEVELS.includes(normalized as LogLevel)) {
    issues.push({
      path: `${configPath}.${key}`,
      message: `Expected one of ${LOG_LEVELS.join(', ')}, got ${JSON.stringify(value)}.`,
    });
    return undefined;
  }
  return normalized as LogLevel;
}

/** Partial bot/global settings extracted from config input. */
interface PartialBotSettings {
  name?: string;
  token?: string;
  isMuted?: boolean;
  isDeaf?: boolean;
  guildId?: string;
  voiceChannelId?: string;
  reconnect: Partial<ReconnectConfig>;
  keepAlive: Partial<KeepAliveConfig>;
  watchdogIntervalMs?: number;
  logLevel?: LogLevel;
}

/**
 * Reads common bot/global fields from an object.
 * @param obj - Source object.
 * @param configPath - Path for issues.
 * @param issues - Mutable issue collector.
 * @param options - Controls which keys are allowed and whether token/name are read.
 * @returns Parsed partial settings.
 */
function readSettings(
  obj: Record<string, unknown>,
  configPath: string,
  issues: ConfigIssue[],
  options: { kind: 'global' | 'bot' },
): PartialBotSettings {
  const allowed = options.kind === 'global' ? GLOBAL_KEYS : BOT_KEYS;
  collectUnknownKeys(obj, allowed, configPath, issues);

  const settings: PartialBotSettings = {
    reconnect: readReconnect(obj['reconnect'], configPath ? `${configPath}.reconnect` : 'reconnect', issues),
    keepAlive: readKeepAlive(obj['keep_alive'], configPath ? `${configPath}.keep_alive` : 'keep_alive', issues),
  };

  if (options.kind === 'bot') {
    const name = readOptionalString(obj, 'name', configPath, issues);
    if (name !== undefined) {
      if (name.length === 0) {
        issues.push({ path: `${configPath}.name`, message: 'Bot name must not be empty when provided.' });
      } else {
        settings.name = name;
      }
    }
    if ('token' in obj) {
      const token = readOptionalString(obj, 'token', configPath, issues);
      if (token !== undefined) {
        settings.token = token;
      }
    }
  }

  const isMuted = readOptionalBoolean(obj, 'is_muted', configPath, issues);
  if (isMuted !== undefined) settings.isMuted = isMuted;
  const isDeaf = readOptionalBoolean(obj, 'is_deaf', configPath, issues);
  if (isDeaf !== undefined) settings.isDeaf = isDeaf;

  const guildId = readOptionalSnowflake(obj, 'guild_id', configPath, issues);
  if (guildId !== undefined) settings.guildId = guildId;
  const voiceChannelId = readOptionalSnowflake(obj, 'voice_channel', configPath, issues);
  if (voiceChannelId !== undefined) settings.voiceChannelId = voiceChannelId;

  const watchdogIntervalMs = readOptionalInteger(obj, 'watchdog_interval_ms', configPath, issues, { minExclusive: 0 });
  if (watchdogIntervalMs !== undefined) settings.watchdogIntervalMs = watchdogIntervalMs;

  const logLevel = readOptionalLogLevel(obj, 'log_level', configPath, issues);
  if (logLevel !== undefined) settings.logLevel = logLevel;

  // Validate reconnect relationship when both ends are present on the same object.
  const base = settings.reconnect.baseDelayMs;
  const max = settings.reconnect.maxDelayMs;
  if (base !== undefined && max !== undefined && max < base) {
    issues.push({
      path: `${configPath}.reconnect.max_delay_ms`,
      message: `max_delay_ms (${max}) must be >= base_delay_ms (${base}).`,
    });
  }

  return settings;
}

/**
 * Merges reconnect config: defaults <- global <- bot.
 * @param globalReconnect - Global partial reconnect.
 * @param botReconnect - Bot partial reconnect.
 * @returns Fully resolved reconnect config.
 */
function mergeReconnect(
  globalReconnect: Partial<ReconnectConfig>,
  botReconnect: Partial<ReconnectConfig>,
): ReconnectConfig {
  return {
    baseDelayMs: botReconnect.baseDelayMs ?? globalReconnect.baseDelayMs ?? DEFAULT_RECONNECT.baseDelayMs,
    maxDelayMs: botReconnect.maxDelayMs ?? globalReconnect.maxDelayMs ?? DEFAULT_RECONNECT.maxDelayMs,
    maxAttempts: botReconnect.maxAttempts ?? globalReconnect.maxAttempts ?? DEFAULT_RECONNECT.maxAttempts,
    stableResetMs: botReconnect.stableResetMs ?? globalReconnect.stableResetMs ?? DEFAULT_RECONNECT.stableResetMs,
  };
}

/**
 * Merges keep-alive config: defaults <- global <- bot.
 * @param globalKeepAlive - Global partial keep-alive.
 * @param botKeepAlive - Bot partial keep-alive.
 * @returns Fully resolved keep-alive config.
 */
function mergeKeepAlive(
  globalKeepAlive: Partial<KeepAliveConfig>,
  botKeepAlive: Partial<KeepAliveConfig>,
): KeepAliveConfig {
  return {
    enabled: botKeepAlive.enabled ?? globalKeepAlive.enabled ?? DEFAULT_KEEP_ALIVE.enabled,
  };
}

/**
 * Returns true when a token looks like an obvious placeholder.
 * @param token - Token to inspect.
 * @returns True if the token is a known placeholder.
 */
function isPlaceholderToken(token: string): boolean {
  const normalized = token.trim().toLowerCase();
  if (PLACEHOLDER_TOKENS.has(normalized)) return true;
  if (normalized.startsWith('your_') && normalized.includes('token')) return true;
  if (normalized.includes('replace') && normalized.includes('token')) return true;
  if (normalized.startsWith('<') && normalized.endsWith('>')) return true;
  return false;
}

/**
 * Masks a Discord bot token for safe display/logging.
 * Keeps a short prefix for identification and redacts the rest.
 * @param token - Raw token.
 * @returns Redacted token representation.
 */
export function maskToken(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length === 0) return '<empty>';
  const prefixLen = Math.min(4, trimmed.length);
  const prefix = trimmed.slice(0, prefixLen);
  return `${prefix}...<redacted>`;
}

/**
 * Converts a resolved config into a safe-to-print structure with tokens redacted.
 * @param config - Resolved config.
 * @returns Deep-cloned plain object with token fields masked.
 */
export function toSafeConfig(config: ResolvedConfig): unknown {
  return {
    bots: config.bots.map((bot) => ({
      name: bot.name,
      token: maskToken(bot.token),
      isMuted: bot.isMuted,
      isDeaf: bot.isDeaf,
      guildId: bot.guildId,
      voiceChannelId: bot.voiceChannelId,
      reconnect: { ...bot.reconnect },
      keepAlive: { ...bot.keepAlive },
      watchdogIntervalMs: bot.watchdogIntervalMs,
      logLevel: bot.logLevel,
    })),
  };
}

/**
 * Loads, expands, validates, and resolves a YAML config file.
 *
 * Validation is aggregated: when possible, all issues are reported together.
 * Environment variable expansion (${VAR}) is applied to every string value before validation.
 *
 * @param options - Load options including config path and optional env source.
 * @returns Fully resolved config with defaults and per-bot inheritance applied.
 * @throws {ConfigError} When the file cannot be read/parsed or validation fails.
 */
export function loadConfig(options: LoadConfigOptions): ResolvedConfig {
  const configPath = path.resolve(options.path);
  const env = options.env ?? process.env;
  const issues: ConfigIssue[] = [];

  let rawText: string;
  try {
    rawText = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError([
      {
        path: 'config',
        message: `Unable to read config file "${configPath}": ${message}`,
      },
    ]);
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(rawText);
  } catch (error) {
    if (error instanceof YAMLParseError) {
      const line = error.linePos?.[0]?.line;
      const col = error.linePos?.[0]?.col;
      const location = line !== undefined && col !== undefined ? ` (line ${line}, column ${col})` : '';
      throw new ConfigError([
        {
          path: 'config',
          message: `Invalid YAML in "${configPath}"${location}: ${error.message}`,
        },
      ]);
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError([
      { path: 'config', message: `Invalid YAML in "${configPath}": ${message}` },
    ]);
  }

  // Expand environment variables before validation so placeholders do not leak into checks.
  const expanded = expandEnv(parsed, env, '', issues);

  if (!isRecord(expanded)) {
    issues.push({
      path: 'config',
      message: `Top-level config must be an object, got ${describeType(expanded)}.`,
    });
    throw new ConfigError(issues);
  }

  collectUnknownKeys(expanded, TOP_LEVEL_KEYS, '', issues);

  // Parse global settings (optional).
  let globalSettings: PartialBotSettings = { reconnect: {}, keepAlive: {} };
  if ('global' in expanded) {
    const globalValue = expanded['global'];
    if (globalValue === undefined || globalValue === null) {
      // Treat null/undefined global as absent for convenience.
      globalSettings = { reconnect: {}, keepAlive: {} };
    } else if (!isRecord(globalValue)) {
      issues.push({ path: 'global', message: `Expected an object, got ${describeType(globalValue)}.` });
    } else {
      globalSettings = readSettings(globalValue, 'global', issues, { kind: 'global' });
    }
  }

  // Parse bots array (required).
  if (!('bots' in expanded)) {
    issues.push({ path: 'bots', message: 'Missing required "bots" array.' });
    throw new ConfigError(issues);
  }

  const botsValue = expanded['bots'];
  if (!Array.isArray(botsValue)) {
    issues.push({ path: 'bots', message: `Expected a non-empty array, got ${describeType(botsValue)}.` });
    throw new ConfigError(issues);
  }
  if (botsValue.length === 0) {
    issues.push({ path: 'bots', message: 'Expected a non-empty array; define at least one bot.' });
    throw new ConfigError(issues);
  }

  const resolvedBots: ResolvedBotConfig[] = [];
  const seenTokens = new Map<string, string>();
  const seenNames = new Map<string, string>();

  for (let index = 0; index < botsValue.length; index += 1) {
    const botPath = `bots[${index}]`;
    const rawBot = botsValue[index];
    if (!isRecord(rawBot)) {
      issues.push({ path: botPath, message: `Expected an object, got ${describeType(rawBot)}.` });
      continue;
    }

    const botSettings = readSettings(rawBot, botPath, issues, { kind: 'bot' });
    const name = botSettings.name ?? `bot-${index + 1}`;

    // Detect duplicate names (including defaults).
    const priorNamePath = seenNames.get(name);
    if (priorNamePath !== undefined) {
      issues.push({
        path: `${botPath}.name`,
        message: `Duplicate bot name ${JSON.stringify(name)} (also used by ${priorNamePath}). Bot names must be unique.`,
      });
    } else {
      seenNames.set(name, botPath);
    }

    // Token validation.
    const rawToken = botSettings.token;
    let token: string | undefined;
    if (!('token' in rawBot)) {
      issues.push({ path: `${botPath}.token`, message: 'Missing required "token" (non-empty string).' });
    } else if (rawToken === undefined) {
      // Present but invalid type/format; a specific issue was already recorded by readSettings.
    } else if (rawToken.length === 0) {
      issues.push({ path: `${botPath}.token`, message: 'Token must not be empty.' });
    } else if (isPlaceholderToken(rawToken)) {
      issues.push({
        path: `${botPath}.token`,
        message: 'Token looks like a placeholder; provide a real Discord bot token (or a ${ENV_VAR} reference).',
      });
    } else {
      token = rawToken;
      const priorTokenPath = seenTokens.get(token);
      if (priorTokenPath !== undefined) {
        issues.push({
          path: `${botPath}.token`,
          message: `Duplicate token detected (also used by ${priorTokenPath}). Each bot must use a unique token.`,
        });
      } else {
        seenTokens.set(token, botPath);
      }
    }

    // Merge settings: defaults <- global <- bot.
    const reconnect = mergeReconnect(globalSettings.reconnect, botSettings.reconnect);
    const keepAlive = mergeKeepAlive(globalSettings.keepAlive, botSettings.keepAlive);
    const isMuted = botSettings.isMuted ?? globalSettings.isMuted ?? false;
    const isDeaf = botSettings.isDeaf ?? globalSettings.isDeaf ?? false;
    const watchdogIntervalMs = botSettings.watchdogIntervalMs ?? globalSettings.watchdogIntervalMs ?? 15_000;
    const logLevel = botSettings.logLevel ?? globalSettings.logLevel ?? 'info';
    const guildId = botSettings.guildId ?? globalSettings.guildId;
    const voiceChannelId = botSettings.voiceChannelId ?? globalSettings.voiceChannelId;

    // Validate merged reconnect constraints (cross-field after merge).
    if (reconnect.maxDelayMs < reconnect.baseDelayMs) {
      issues.push({
        path: `${botPath}.reconnect`,
        message:
          `Resolved reconnect.max_delay_ms (${reconnect.maxDelayMs}) must be >= reconnect.base_delay_ms (${reconnect.baseDelayMs}). ` +
          'Check merged global/bot reconnect values.',
      });
    }

    // Required fields after merge.
    if (guildId === undefined) {
      issues.push({
        path: `${botPath}.guild_id`,
        message: 'Missing required "guild_id" after merging global and bot config (quoted snowflake string).',
      });
    }
    if (voiceChannelId === undefined) {
      issues.push({
        path: `${botPath}.voice_channel`,
        message: 'Missing required "voice_channel" after merging global and bot config (quoted snowflake string).',
      });
    }

    // Only emit a resolved bot when required fields are present; issues were already recorded.
    if (token !== undefined && guildId !== undefined && voiceChannelId !== undefined) {
      resolvedBots.push({
        name,
        token,
        isMuted,
        isDeaf,
        guildId,
        voiceChannelId,
        reconnect,
        keepAlive,
        watchdogIntervalMs,
        logLevel,
      });
    }
  }

  if (issues.length > 0) {
    throw new ConfigError(issues);
  }

  return { bots: resolvedBots };
}
