import { describe, expect, it } from 'vitest';
import {
  FATAL_CLOSE_CODES,
  describeError,
  isFatalCloseCode,
  isFatalLoginError,
  redactSecrets,
} from '../src/bot/errors.js';

describe('FATAL_CLOSE_CODES', () => {
  it('contains exactly the permanent gateway/voice close codes', () => {
    expect([...FATAL_CLOSE_CODES].sort((a, b) => a - b)).toEqual([
      4003, 4004, 4010, 4011, 4012, 4013, 4014,
    ]);
  });

  it('isFatalCloseCode classifies permanent and transient codes', () => {
    for (const code of FATAL_CLOSE_CODES) {
      expect(isFatalCloseCode(code)).toBe(true);
    }
    expect(isFatalCloseCode(4000)).toBe(false);
    expect(isFatalCloseCode(1000)).toBe(false);
    expect(isFatalCloseCode(4008)).toBe(false);
  });
});

describe('isFatalLoginError', () => {
  it('detects discord.js token/intent error names', () => {
    expect(isFatalLoginError({ name: 'TokenInvalid' })).toBe(true);
    expect(isFatalLoginError({ name: 'TokenMissing' })).toBe(true);
    expect(isFatalLoginError({ name: 'DisallowedIntents' })).toBe(true);
    // DiscordjsError exposes "Error [TokenInvalid]" as its name.
    expect(isFatalLoginError({ name: 'Error [TokenInvalid]' })).toBe(true);
  });

  it('detects discord.js error codes', () => {
    expect(isFatalLoginError({ code: 'TokenInvalid' })).toBe(true);
    expect(isFatalLoginError({ code: 'TokenMissing' })).toBe(true);
    expect(isFatalLoginError({ code: 'DisallowedIntents' })).toBe(true);
  });

  it('detects HTTP 401/403 shapes', () => {
    expect(isFatalLoginError({ status: 401 })).toBe(true);
    expect(isFatalLoginError({ statusCode: 403 })).toBe(true);
    expect(isFatalLoginError({ httpStatus: 401 })).toBe(true);
    expect(isFatalLoginError({ code: 401 })).toBe(true);
    expect(isFatalLoginError({ code: 403 })).toBe(true);
  });

  it('detects WebSocket 4004/4014 close codes', () => {
    expect(isFatalLoginError({ code: 4004 })).toBe(true);
    expect(isFatalLoginError({ closeCode: 4014 })).toBe(true);
    expect(isFatalLoginError({ closeCode: 4004 })).toBe(true);
  });

  it('walks the cause chain', () => {
    const wrapped = new Error('login failed', { cause: { name: 'TokenInvalid' } });
    expect(isFatalLoginError(wrapped)).toBe(true);
  });

  it('treats network and server errors as transient', () => {
    expect(isFatalLoginError({ code: 'ECONNRESET' })).toBe(false);
    expect(isFatalLoginError({ code: 'ETIMEDOUT' })).toBe(false);
    expect(isFatalLoginError(new Error('connect ETIMEDOUT'))).toBe(false);
    expect(isFatalLoginError({ name: 'HTTPError', status: 500 })).toBe(false);
    expect(isFatalLoginError({ status: 429 })).toBe(false);
    expect(isFatalLoginError({ closeCode: 4000 })).toBe(false);
    expect(isFatalLoginError(null)).toBe(false);
    expect(isFatalLoginError(undefined)).toBe(false);
  });
});

describe('describeError', () => {
  it('includes name, code and message', () => {
    const text = describeError({
      name: 'DiscordjsError',
      code: 'TokenInvalid',
      message: 'An invalid token was provided',
    });
    expect(text).toContain('DiscordjsError');
    expect(text).toContain('TokenInvalid');
    expect(text).toContain('An invalid token was provided');
  });

  it('includes HTTP status codes', () => {
    const text = describeError({ status: 401, message: 'Unauthorized' });
    expect(text).toContain('401');
    expect(text).toContain('Unauthorized');
  });

  it('describes core Error instances', () => {
    const text = describeError(new Error('socket hang up'));
    expect(text).toContain('Error');
    expect(text).toContain('socket hang up');
  });

  it('never includes token-like strings', () => {
    const token = 'FAKE_TOKEN_PART_ONE_X.FAKE2.FAKE_TOKEN_PART_THREE_X';
    const text = describeError(new Error(`login failed for token ${token}`));
    expect(text).not.toContain(token);
    expect(text).not.toContain('FAKE_TOKEN');
    expect(text).toContain('[REDACTED]');
  });

  it('redacts bearer and placeholder-style secrets', () => {
    expect(redactSecrets('Authorization: Bot abcdefghijklmnopqrstuvwxyz')).toContain('[REDACTED]');
    expect(redactSecrets('token=SUPER_SECRET_DISCORD_TOKEN_1234567890')).not.toContain(
      'SUPER_SECRET_DISCORD_TOKEN_1234567890',
    );
  });

  it('handles primitives, null and circular-ish values safely', () => {
    expect(describeError('boom')).toContain('boom');
    expect(describeError(42)).toBe('42');
    expect(describeError(null)).toBe('null');
    expect(describeError(undefined)).toBe('undefined');
    expect(describeError({ code: 4004 })).toContain('4004');
  });
});
