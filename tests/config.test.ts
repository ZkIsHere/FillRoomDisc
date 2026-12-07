import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigError, loadConfig, maskToken, toSafeConfig } from '../src/config.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fillroomdisc-config-'));
  tempDirs.push(dir);
  return dir;
}

function writeConfig(dir: string, name: string, contents: string): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, contents, 'utf8');
  return filePath;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('loadConfig', () => {
  it('loads a minimal valid config and applies defaults', () => {
    const dir = makeTempDir();
    const configPath = writeConfig(
      dir,
      'config.yaml',
      [
        'global:',
        '  guild_id: "123456789012345678"',
        '  voice_channel: "234567890123456789"',
        'bots:',
        '  - name: "main"',
        '    token: "real-token-123456"',
        '',
      ].join('\n'),
    );

    const config = loadConfig({ path: configPath, env: {} });
    expect(config.bots).toHaveLength(1);
    const bot = config.bots[0]!;
    expect(bot.name).toBe('main');
    expect(bot.token).toBe('real-token-123456');
    expect(bot.guildId).toBe('123456789012345678');
    expect(bot.voiceChannelId).toBe('234567890123456789');
    expect(bot.isMuted).toBe(false);
    expect(bot.isDeaf).toBe(false);
    expect(bot.watchdogIntervalMs).toBe(15000);
    expect(bot.logLevel).toBe('info');
    expect(bot.keepAlive).toEqual({ enabled: true });
    expect(bot.reconnect).toEqual({
      baseDelayMs: 1000,
      maxDelayMs: 60000,
      maxAttempts: 0,
      stableResetMs: 60000,
    });
  });

  it('applies per-bot overrides over global values', () => {
    const dir = makeTempDir();
    const configPath = writeConfig(
      dir,
      'config.yaml',
      [
        'global:',
        '  guild_id: "123456789012345678"',
        '  voice_channel: "234567890123456789"',
        '  is_muted: false',
        '  is_deaf: false',
        '  log_level: info',
        '  watchdog_interval_ms: 15000',
        '  reconnect:',
        '    base_delay_ms: 1000',
        '    max_delay_ms: 60000',
        '    max_attempts: 0',
        '    stable_reset_ms: 60000',
        '  keep_alive:',
        '    enabled: true',
        'bots:',
        '  - name: "override"',
        '    token: "token-override-1"',
        '    guild_id: "999999999999999999"',
        '    voice_channel: "888888888888888888"',
        '    is_muted: true',
        '    is_deaf: true',
        '    log_level: debug',
        '    watchdog_interval_ms: 5000',
        '    reconnect:',
        '      base_delay_ms: 2000',
        '      max_delay_ms: 120000',
        '      max_attempts: 5',
        '      stable_reset_ms: 30000',
        '    keep_alive:',
        '      enabled: false',
        '',
      ].join('\n'),
    );

    const config = loadConfig({ path: configPath, env: {} });
    const bot = config.bots[0]!;
    expect(bot.guildId).toBe('999999999999999999');
    expect(bot.voiceChannelId).toBe('888888888888888888');
    expect(bot.isMuted).toBe(true);
    expect(bot.isDeaf).toBe(true);
    expect(bot.logLevel).toBe('debug');
    expect(bot.watchdogIntervalMs).toBe(5000);
    expect(bot.reconnect).toEqual({
      baseDelayMs: 2000,
      maxDelayMs: 120000,
      maxAttempts: 5,
      stableResetMs: 30000,
    });
    expect(bot.keepAlive).toEqual({ enabled: false });
  });
});

describe('loadConfig validation', () => {
  it('reports missing guild_id and voice_channel after merge', () => {
    const dir = makeTempDir();
    const configPath = writeConfig(
      dir,
      'config.yaml',
      ['bots:', '  - name: "missing-ids"', '    token: "token-a"', ''].join('\n'),
    );

    expect(() => loadConfig({ path: configPath, env: {} })).toThrow(ConfigError);
    try {
      loadConfig({ path: configPath, env: {} });
    } catch (error) {
      const err = error as ConfigError;
      const messages = err.issues.map((issue) => `${issue.path}: ${issue.message}`);
      expect(messages.some((m) => m.includes('bots[0].guild_id'))).toBe(true);
      expect(messages.some((m) => m.includes('bots[0].voice_channel'))).toBe(true);
      expect(err.issues.length).toBeGreaterThanOrEqual(2);
    }
  });

  it('rejects duplicate tokens across bots', () => {
    const dir = makeTempDir();
    const configPath = writeConfig(
      dir,
      'config.yaml',
      [
        'global:',
        '  guild_id: "123456789012345678"',
        '  voice_channel: "234567890123456789"',
        'bots:',
        '  - name: "a"',
        '    token: "same-token"',
        '  - name: "b"',
        '    token: "same-token"',
        '',
      ].join('\n'),
    );

    try {
      loadConfig({ path: configPath, env: {} });
      throw new Error('expected to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const err = error as ConfigError;
      expect(err.issues.some((i) => i.path === 'bots[1].token' && i.message.includes('Duplicate token'))).toBe(true);
    }
  });

  it('rejects duplicate bot names', () => {
    const dir = makeTempDir();
    const configPath = writeConfig(
      dir,
      'config.yaml',
      [
        'global:',
        '  guild_id: "123456789012345678"',
        '  voice_channel: "234567890123456789"',
        'bots:',
        '  - name: "same"',
        '    token: "token-1"',
        '  - name: "same"',
        '    token: "token-2"',
        '',
      ].join('\n'),
    );

    try {
      loadConfig({ path: configPath, env: {} });
      throw new Error('expected to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const err = error as ConfigError;
      expect(err.issues.some((i) => i.path === 'bots[1].name' && i.message.includes('Duplicate bot name'))).toBe(true);
    }
  });

  it('rejects bad snowflake and gives a quoting hint for numeric IDs', () => {
    const dir = makeTempDir();
    const configPath = writeConfig(
      dir,
      'config.yaml',
      [
        'global:',
        '  guild_id: 123456789012345678',
        '  voice_channel: "not-a-snowflake"',
        'bots:',
        '  - name: "bad"',
        '    token: "token-bad"',
        '',
      ].join('\n'),
    );

    try {
      loadConfig({ path: configPath, env: {} });
      throw new Error('expected to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const err = error as ConfigError;
      const guildIssue = err.issues.find((i) => i.path === 'global.guild_id');
      const channelIssue = err.issues.find((i) => i.path === 'global.voice_channel');
      expect(guildIssue?.message).toContain('quoted strings');
      expect(guildIssue?.message).toContain('numeric value');
      expect(guildIssue?.message).toMatch(/change it to "\d+" \(quoted\)/);
      expect(channelIssue?.message).toContain('snowflake');
    }
  });

  it('rejects unknown keys (e.g. void_channel typo)', () => {
    const dir = makeTempDir();
    const configPath = writeConfig(
      dir,
      'config.yaml',
      [
        'global:',
        '  guild_id: "123456789012345678"',
        '  void_channel: "234567890123456789"',
        'bots:',
        '  - name: "typo"',
        '    token: "token-typo"',
        '    voice_channel: "234567890123456789"',
        '',
      ].join('\n'),
    );

    try {
      loadConfig({ path: configPath, env: {} });
      throw new Error('expected to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const err = error as ConfigError;
      expect(err.issues.some((i) => i.path === 'global.void_channel' && i.message.includes('Unknown key'))).toBe(true);
    }
  });

  it('expands environment variables and reports missing env vars', () => {
    const dir = makeTempDir();
    const configPath = writeConfig(
      dir,
      'config.yaml',
      [
        'global:',
        '  guild_id: "123456789012345678"',
        '  voice_channel: "234567890123456789"',
        'bots:',
        '  - name: "env-bot"',
        '    token: "${MY_BOT_TOKEN}"',
        '',
      ].join('\n'),
    );

    const ok = loadConfig({ path: configPath, env: { MY_BOT_TOKEN: 'secret-from-env' } });
    expect(ok.bots[0]!.token).toBe('secret-from-env');

    try {
      loadConfig({ path: configPath, env: {} });
      throw new Error('expected to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const err = error as ConfigError;
      expect(err.issues.some((i) => i.message.includes('MY_BOT_TOKEN') && i.message.includes('Missing environment variable'))).toBe(true);
    }
  });

  it('merges nested reconnect settings partially (bot overrides only some fields)', () => {
    const dir = makeTempDir();
    const configPath = writeConfig(
      dir,
      'config.yaml',
      [
        'global:',
        '  guild_id: "123456789012345678"',
        '  voice_channel: "234567890123456789"',
        '  reconnect:',
        '    base_delay_ms: 2000',
        '    max_delay_ms: 120000',
        'bots:',
        '  - name: "partial"',
        '    token: "token-partial"',
        '    reconnect:',
        '      max_attempts: 7',
        '',
      ].join('\n'),
    );

    const config = loadConfig({ path: configPath, env: {} });
    expect(config.bots[0]!.reconnect).toEqual({
      baseDelayMs: 2000,
      maxDelayMs: 120000,
      maxAttempts: 7,
      stableResetMs: 60000,
    });
  });

  it('rejects an empty bots array', () => {
    const dir = makeTempDir();
    const configPath = writeConfig(dir, 'config.yaml', ['global:', '  guild_id: "123456789012345678"', 'bots: []', ''].join('\n'));

    try {
      loadConfig({ path: configPath, env: {} });
      throw new Error('expected to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const err = error as ConfigError;
      expect(err.issues.some((i) => i.path === 'bots' && i.message.toLowerCase().includes('non-empty'))).toBe(true);
    }
  });
});

describe('token masking', () => {
  it('maskToken and toSafeConfig never expose raw tokens', () => {
    const rawToken = 'SUPER_SECRET_DISCORD_TOKEN_1234567890';
    const dir = makeTempDir();
    const configPath = writeConfig(
      dir,
      'config.yaml',
      [
        'global:',
        '  guild_id: "123456789012345678"',
        '  voice_channel: "234567890123456789"',
        'bots:',
        `  - name: "mask"`,
        `    token: "${rawToken}"`,
        '',
      ].join('\n'),
    );

    const config = loadConfig({ path: configPath, env: {} });
    const masked = maskToken(rawToken);
    expect(masked).not.toContain(rawToken);
    expect(masked).toContain('...<redacted>');

    const safe = toSafeConfig(config);
    const serialized = JSON.stringify(safe);
    expect(serialized).not.toContain(rawToken);
    expect(serialized).toContain('...<redacted>');
  });
});
