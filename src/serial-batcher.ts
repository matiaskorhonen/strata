/** Schedules a callback once, e.g. `requestAnimationFrame`. */
export type Scheduler = (callback: () => void) => void;

/**
 * Collects bytes from the guest's serial port and hands them to `sink` in one
 * chunk per scheduler tick (an animation frame in the browser). Writing to the
 * terminal one byte at a time is very slow, so this keeps it to one write per
 * frame however much the guest prints.
 */
export class SerialBatcher {
  private buffer: Uint8Array;
  private length = 0;
  private scheduled = false;

  constructor(
    private readonly sink: (chunk: Uint8Array) => void,
    private readonly schedule: Scheduler,
    initialCapacity = 4096,
  ) {
    this.buffer = new Uint8Array(Math.max(1, initialCapacity));
  }

  /** Number of bytes waiting for the next flush. */
  get pending(): number {
    return this.length;
  }

  push(byte: number): void {
    if (this.length === this.buffer.length) {
      const grown = new Uint8Array(this.buffer.length * 2);
      grown.set(this.buffer);
      this.buffer = grown;
    }
    this.buffer[this.length++] = byte;

    if (!this.scheduled) {
      this.scheduled = true;
      this.schedule(() => this.flush());
    }
  }

  /** Hands everything buffered so far to the sink. Safe to call at any time. */
  flush(): void {
    this.scheduled = false;
    if (this.length === 0) return;
    const chunk = this.buffer.slice(0, this.length);
    this.length = 0;
    this.sink(chunk);
  }
}
