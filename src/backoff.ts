/** Options for {@link Backoff}. */
export interface BackoffOptions {
  /** Base delay in milliseconds for the first attempt. */
  baseDelayMs: number;
  /** Maximum delay cap in milliseconds. */
  maxDelayMs: number;
  /** Maximum number of attempts; 0 means unlimited. */
  maxAttempts: number;
  /** Additive jitter ratio (e.g. 0.2 means +/-20% of raw delay). Defaults to 0.2. */
  jitterRatio?: number;
  /** Random function returning a number in [0, 1). Injectable for tests. Defaults to Math.random. */
  random?: () => number;
}

/** Result of a single backoff step. */
export interface BackoffStep {
  /** Delay to wait before the next attempt, in integer milliseconds. */
  delayMs: number;
  /** 1-based attempt number for this step. */
  attempt: number;
}

/**
 * Exponential backoff calculator with optional jitter.
 *
 * The delay formula is:
 *   raw = min(maxDelayMs, baseDelayMs * 2^(attempt-1))
 *   jittered = raw + raw * jitterRatio * (random * 2 - 1)
 *   delayMs = clamp(round(jittered), 0, maxDelayMs)
 *
 * A `maxAttempts` of 0 means unlimited attempts.
 */
export class Backoff {
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxAttempts: number;
  private readonly jitterRatio: number;
  private readonly random: () => number;
  private consumedAttempts: number;

  /**
   * Creates a new Backoff.
   * @param options - Backoff configuration.
   * @throws {Error} When options are invalid.
   */
  constructor(options: BackoffOptions) {
    if (!Number.isInteger(options.baseDelayMs) || options.baseDelayMs <= 0) {
      throw new Error(`baseDelayMs must be an integer > 0, got ${options.baseDelayMs}`);
    }
    if (!Number.isInteger(options.maxDelayMs) || options.maxDelayMs < options.baseDelayMs) {
      throw new Error(
        `maxDelayMs must be an integer >= baseDelayMs (${options.baseDelayMs}), got ${options.maxDelayMs}`,
      );
    }
    if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 0) {
      throw new Error(`maxAttempts must be an integer >= 0, got ${options.maxAttempts}`);
    }
    const jitterRatio = options.jitterRatio ?? 0.2;
    if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1) {
      throw new Error(`jitterRatio must be a finite number between 0 and 1, got ${jitterRatio}`);
    }
    const random = options.random ?? Math.random;
    if (typeof random !== 'function') {
      throw new Error('random must be a function');
    }

    this.baseDelayMs = options.baseDelayMs;
    this.maxDelayMs = options.maxDelayMs;
    this.maxAttempts = options.maxAttempts;
    this.jitterRatio = jitterRatio;
    this.random = random;
    this.consumedAttempts = 0;
  }

  /**
   * Number of next() calls consumed so far.
   * Reset to 0 by {@link reset}.
   */
  get attempt(): number {
    return this.consumedAttempts;
  }

  /**
   * Computes the next backoff step.
   *
   * @returns The next delay/attempt, or null when maxAttempts is reached.
   */
  next(): BackoffStep | null {
    if (this.maxAttempts > 0 && this.consumedAttempts >= this.maxAttempts) {
      return null;
    }

    const attemptNumber = this.consumedAttempts + 1;
    this.consumedAttempts = attemptNumber;

    const exponent = attemptNumber - 1;
    const raw = Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** exponent);

    // Additive jitter: +/- jitterRatio of raw.
    const randomValue = this.random();
    const clampedRandom = Number.isFinite(randomValue) ? Math.min(1, Math.max(0, randomValue)) : 0.5;
    const offset = raw * this.jitterRatio * (clampedRandom * 2 - 1);
    const jittered = raw + offset;

    // Clamp to [0, maxDelayMs] and round to an integer millisecond value.
    const delayMs = Math.max(0, Math.min(this.maxDelayMs, Math.round(jittered)));

    return { delayMs, attempt: attemptNumber };
  }

  /**
   * Resets the backoff state so the next call to {@link next} starts at attempt 1.
   */
  reset(): void {
    this.consumedAttempts = 0;
  }
}
