import { Readable } from 'node:stream';

/**
 * A minimal, valid Opus packet for silence.
 *
 * `0xF8 0xFF 0xFE` is the canonical 3-byte Opus DTX/silence frame used by
 * Discord voice clients. It is 20 ms of silence and is safe to send repeatedly.
 */
export const SILENCE_FRAME: Buffer = Buffer.from([0xf8, 0xff, 0xfe]);

/** Default interval between silence frames: one 20 ms Opus frame. */
export const DEFAULT_SILENCE_INTERVAL_MS = 20;

/** Options for {@link SilenceStream}. */
export interface SilenceStreamOptions {
  /** Milliseconds between frames. Defaults to {@link DEFAULT_SILENCE_INTERVAL_MS}. */
  intervalMs?: number;
  /** Frame to emit. Defaults to {@link SILENCE_FRAME}. */
  frame?: Buffer;
}

/**
 * Infinite, backpressure-aware Opus silence stream.
 *
 * One {@link SILENCE_FRAME}-sized packet is pushed every `intervalMs` (20 ms by
 * default). When the consumer stops reading, `push()` returns false and the
 * timer is not rescheduled until the next `_read()` call, so the stream never
 * grows without bound. Destroying the stream clears the timer and stops
 * emissions.
 */
export class SilenceStream extends Readable {
  private readonly intervalMs: number;
  private readonly frame: Buffer;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  /**
   * Creates a silence stream.
   * @param options - Interval and frame overrides.
   * @throws {RangeError} When `intervalMs` is not a positive finite number.
   * @throws {TypeError} When `frame` is not a Buffer.
   */
  constructor(options: SilenceStreamOptions = {}) {
    super();

    const intervalMs = options.intervalMs ?? DEFAULT_SILENCE_INTERVAL_MS;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError(`intervalMs must be a positive finite number, got ${String(intervalMs)}`);
    }

    const frame = options.frame ?? SILENCE_FRAME;
    if (!Buffer.isBuffer(frame)) {
      throw new TypeError('frame must be a Buffer');
    }

    this.intervalMs = intervalMs;
    this.frame = frame;

    // Start ticking immediately. `_read()` will resume scheduling after a
    // backpressure pause instead of waiting for the consumer to start flowing.
    this.scheduleNext();
  }

  /** @inheritdoc */
  override _read(): void {
    this.scheduleNext();
  }

  /** @inheritdoc */
  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.stopped = true;
    this.clearTimer();
    callback(error);
  }

  /**
   * Schedules one frame push if none is pending.
   */
  private scheduleNext(): void {
    if (this.stopped || this.timer !== null) return;

    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.stopped) return;

      // `push()` returning false means the internal buffer is full. Do not
      // schedule another tick; Node will call `_read()` again when the
      // consumer drains the buffer.
      if (this.push(this.frame)) {
        this.scheduleNext();
      }
    }, this.intervalMs);
  }

  /**
   * Clears any pending frame timer.
   */
  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }
}
