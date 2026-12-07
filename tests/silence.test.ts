import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SILENCE_INTERVAL_MS, SILENCE_FRAME, SilenceStream } from '../src/bot/silence.js';

/**
 * Collects chunks emitted by a stream in flowing mode.
 */
function collectFrames(stream: SilenceStream): Buffer[] {
  const frames: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => {
    frames.push(chunk);
  });
  return frames;
}

/**
 * Yields to Node's nextTick queue so Readable can enter flowing mode.
 *
 * Readable defers `resume()` to `process.nextTick`, which a microtask does not
 * flush. `setImmediate` is deliberately not faked by the tests, so awaiting it
 * gives the stream a chance to call `_read()` before timers are advanced.
 */
function flushReadable(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('SilenceStream', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('exports a valid 3-byte Opus DTX/silence frame', () => {
    expect(Buffer.isBuffer(SILENCE_FRAME)).toBe(true);
    expect(SILENCE_FRAME).toHaveLength(3);
    expect([...SILENCE_FRAME]).toEqual([0xf8, 0xff, 0xfe]);
    expect(DEFAULT_SILENCE_INTERVAL_MS).toBe(20);
  });

  it('emits one default frame every 20ms in flowing mode', async () => {
    const stream = new SilenceStream();
    const frames = collectFrames(stream);

    expect(frames).toHaveLength(0);
    await flushReadable();
    vi.advanceTimersByTime(100);

    expect(frames).toHaveLength(5);
    for (const frame of frames) {
      expect(frame).toHaveLength(3);
      expect(frame.equals(SILENCE_FRAME)).toBe(true);
    }

    stream.destroy();
  });

  it('respects a custom interval and custom frame', async () => {
    const customFrame = Buffer.from([0x01, 0x02, 0x03]);
    const stream = new SilenceStream({ intervalMs: 10, frame: customFrame });
    const frames = collectFrames(stream);

    await flushReadable();
    vi.advanceTimersByTime(45);

    expect(frames).toHaveLength(4);
    for (const frame of frames) {
      expect(frame).toHaveLength(3);
      expect(frame.equals(customFrame)).toBe(true);
    }

    stream.destroy();
  });

  it('stops emitting after destroy', async () => {
    const stream = new SilenceStream({ intervalMs: 10 });
    const frames = collectFrames(stream);

    await flushReadable();
    vi.advanceTimersByTime(40);
    expect(frames).toHaveLength(4);

    stream.destroy();
    vi.advanceTimersByTime(1000);

    expect(frames).toHaveLength(4);
  });

  it('does not crash when the consumer applies backpressure', () => {
    // A frame larger than the default 16 KiB highWaterMark forces push() to
    // return false, exercising the backpressure branch.
    const stream = new SilenceStream({ frame: Buffer.alloc(20_000) });
    stream.read(0);

    expect(() => vi.advanceTimersByTime(100)).not.toThrow();
    expect(stream.destroyed).toBe(false);

    stream.destroy();
    expect(stream.destroyed).toBe(true);
  });

  it('rejects invalid intervals', () => {
    expect(() => new SilenceStream({ intervalMs: 0 })).toThrow(RangeError);
    expect(() => new SilenceStream({ intervalMs: Number.POSITIVE_INFINITY })).toThrow(RangeError);
  });
});

