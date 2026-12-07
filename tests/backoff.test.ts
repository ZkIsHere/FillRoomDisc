import { describe, expect, it } from 'vitest';
import { Backoff } from '../src/backoff.js';

describe('Backoff', () => {
  it('produces exponential delays without jitter', () => {
    const backoff = new Backoff({
      baseDelayMs: 1000,
      maxDelayMs: 60000,
      maxAttempts: 0,
      jitterRatio: 0,
      random: () => 0.5,
    });

    expect(backoff.next()).toEqual({ delayMs: 1000, attempt: 1 });
    expect(backoff.next()).toEqual({ delayMs: 2000, attempt: 2 });
    expect(backoff.next()).toEqual({ delayMs: 4000, attempt: 3 });
    expect(backoff.next()).toEqual({ delayMs: 8000, attempt: 4 });
  });

  it('caps delay at maxDelayMs', () => {
    const backoff = new Backoff({
      baseDelayMs: 1000,
      maxDelayMs: 5000,
      maxAttempts: 0,
      jitterRatio: 0,
      random: () => 0.5,
    });

    expect(backoff.next()).toEqual({ delayMs: 1000, attempt: 1 });
    expect(backoff.next()).toEqual({ delayMs: 2000, attempt: 2 });
    expect(backoff.next()).toEqual({ delayMs: 4000, attempt: 3 });
    expect(backoff.next()).toEqual({ delayMs: 5000, attempt: 4 });
    expect(backoff.next()).toEqual({ delayMs: 5000, attempt: 5 });
  });

  it('applies additive jitter within bounds and clamps to maxDelayMs', () => {
    const baseDelayMs = 1000;
    const maxDelayMs = 1050;
    const jitterRatio = 0.2;

    const low = new Backoff({ baseDelayMs, maxDelayMs, maxAttempts: 0, jitterRatio, random: () => 0 });
    const mid = new Backoff({ baseDelayMs, maxDelayMs, maxAttempts: 0, jitterRatio, random: () => 0.5 });
    const high = new Backoff({ baseDelayMs, maxDelayMs, maxAttempts: 0, jitterRatio, random: () => 1 });

    // raw = 1000, jitter range +/-200 => [800, 1200], clamped to [0, 1050]
    expect(low.next()).toEqual({ delayMs: 800, attempt: 1 });
    expect(mid.next()).toEqual({ delayMs: 1000, attempt: 1 });
    expect(high.next()).toEqual({ delayMs: 1050, attempt: 1 });
  });

  it('resets attempts back to the first step', () => {
    const backoff = new Backoff({
      baseDelayMs: 1000,
      maxDelayMs: 60000,
      maxAttempts: 0,
      jitterRatio: 0,
      random: () => 0.5,
    });

    expect(backoff.next()).toEqual({ delayMs: 1000, attempt: 1 });
    expect(backoff.next()).toEqual({ delayMs: 2000, attempt: 2 });
    expect(backoff.attempt).toBe(2);

    backoff.reset();
    expect(backoff.attempt).toBe(0);
    expect(backoff.next()).toEqual({ delayMs: 1000, attempt: 1 });
  });

  it('respects maxAttempts when greater than zero', () => {
    const backoff = new Backoff({
      baseDelayMs: 1000,
      maxDelayMs: 60000,
      maxAttempts: 3,
      jitterRatio: 0,
      random: () => 0.5,
    });

    expect(backoff.next()).toEqual({ delayMs: 1000, attempt: 1 });
    expect(backoff.next()).toEqual({ delayMs: 2000, attempt: 2 });
    expect(backoff.next()).toEqual({ delayMs: 4000, attempt: 3 });
    expect(backoff.next()).toBeNull();
    expect(backoff.next()).toBeNull();
    expect(backoff.attempt).toBe(3);
  });

  it('treats maxAttempts=0 as unlimited', () => {
    const backoff = new Backoff({
      baseDelayMs: 500,
      maxDelayMs: 500,
      maxAttempts: 0,
      jitterRatio: 0,
      random: () => 0.5,
    });

    for (let i = 1; i <= 20; i += 1) {
      const step = backoff.next();
      expect(step).not.toBeNull();
      expect(step?.attempt).toBe(i);
      expect(step?.delayMs).toBe(500);
    }
    expect(backoff.attempt).toBe(20);
  });

  it('tracks attempt as the number of consumed next() calls', () => {
    const backoff = new Backoff({ baseDelayMs: 100, maxDelayMs: 1000, maxAttempts: 2, jitterRatio: 0 });
    expect(backoff.attempt).toBe(0);
    backoff.next();
    expect(backoff.attempt).toBe(1);
    backoff.next();
    expect(backoff.attempt).toBe(2);
    backoff.next(); // returns null, should not consume
    expect(backoff.attempt).toBe(2);
  });
});
