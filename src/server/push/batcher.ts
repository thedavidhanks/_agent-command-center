// Batches a burst of push-worthy alerts into one message, and rate-limits
// how often a push goes out (Phase 7, milestone M25, GitHub issue #1, item
// 5). It holds no network code, so a test can check the batching and the
// rate limit without a fake server.
import type { PushItem } from './messages.js';

export interface PushBatcherOptions<T> {
  /** Sends one batch. Called at most once per flush. */
  send: (items: T[]) => void | Promise<void>;
  /** How long to wait for more items before a batch goes out. */
  collectWindowMs?: number;
  /** The least time between two sends. A batch waits out the rest of this window instead of sending early. */
  minIntervalMs?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

/** Collects items added with add() and flushes them as one array, debounced and rate-limited. */
export class PushBatcher<T = PushItem> {
  private queue: T[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastSentAt = 0;
  private readonly collectWindowMs: number;
  private readonly minIntervalMs: number;

  constructor(private readonly opts: PushBatcherOptions<T>) {
    this.collectWindowMs = opts.collectWindowMs ?? 2_000;
    this.minIntervalMs = opts.minIntervalMs ?? 60_000;
  }

  add(item: T): void {
    this.queue.push(item);
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.timer) return;
    const now = Date.now();
    const earliestAllowed = this.lastSentAt === 0 ? now : this.lastSentAt + this.minIntervalMs;
    const wait = Math.max(this.collectWindowMs, earliestAllowed - now);
    this.timer = setTimeout(() => this.flush(), wait);
  }

  private flush(): void {
    this.timer = null;
    const items = this.queue.splice(0);
    if (items.length === 0) return;
    this.lastSentAt = Date.now();
    try {
      const result = this.opts.send(items);
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch((err) => this.opts.log?.('push: batch send failed', { error: String(err) }));
      }
    } catch (err) {
      this.opts.log?.('push: batch send failed', { error: String(err) });
    }
  }

  /** Stops the pending timer without sending. Used when the wiring disconnects. */
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
  }
}
