/** Wall-clock bounds for work on untrusted input.
 *
 * Nothing hung across 932 hostile files, but "did not hang on the corpus we tried" is not a
 * guarantee — a quadratic path or a pathological loop only needs the right input. Every unbounded
 * loop in the reader takes a deadline, so the worst case is a `TimeoutError` rather than a wedged
 * process.
 *
 * `Date.now()` is not free, so `expired()` samples it every 4096 calls. That keeps the check off
 * the hot path while still firing within milliseconds of the limit. */

export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`operation exceeded its ${ms}ms deadline`);
  }
}

export class Deadline {
  private readonly until: number;
  private ticks = 0;
  private fired = false;

  constructor(
    readonly ms: number,
    now = Date.now(),
  ) {
    this.until = ms > 0 ? now + ms : Infinity;
  }

  /** Never expires. Used as the default so callers opt in to bounding rather than out. */
  static none(): Deadline {
    return new Deadline(0);
  }

  get bounded(): boolean {
    return this.until !== Infinity;
  }

  expired(): boolean {
    if (this.until === Infinity) return false;
    if (this.fired) return true;
    if ((this.ticks++ & 0xfff) !== 0) return false;
    if (Date.now() >= this.until) {
      this.fired = true;
      return true;
    }
    return false;
  }

  /** Same sampling, but throws. For call sites that cannot meaningfully return early. */
  check(): void {
    if (this.expired()) throw new TimeoutError(this.ms);
  }
}
