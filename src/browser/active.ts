/** Time made active by inputs: each input makes the `windowMs` after it active, and overlapping windows count once. */
export class ActiveTime {
  private total = 0;
  private until = 0;

  constructor(private readonly windowMs: number) {}

  input(at: number): void {
    const from = Math.max(at, this.until);
    if (at + this.windowMs > from) this.total += at + this.windowMs - from;
    this.until = Math.max(this.until, at + this.windowMs);
  }

  /** Active time carried in from a previous page of the same buffer. */
  add(ms: number): void {
    this.total += Math.max(0, ms);
  }

  /** The active time up to `end`; what runs past it stays for the next call. */
  take(end: number): number {
    const carried = Math.min(this.total, Math.max(0, this.until - end));
    const taken = this.total - carried;
    this.total = carried;

    return taken;
  }
}
