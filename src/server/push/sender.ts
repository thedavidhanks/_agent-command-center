// Sends a push through ntfy's plain HTTP API (Phase 7, milestone M25, GitHub
// issue #1). Dave chose ntfy on 2026-12-23, because he already reads ntfy on
// his phone. This file uses Node's built-in fetch, so it adds no dependency.
//
// Rules this file enforces:
//   1. Outbound only. It never opens a port or a listener.
//   2. It fails closed and quietly. A network error or a non-2xx response
//      logs one line without the topic or the token, retries a small bounded
//      number of times with backoff, and never throws.
//   3. ntfy header values must be ASCII, so every header is sanitized and
//      capped in length before it leaves ACC.
import type { FetchLike } from '../asana/client.js';

export type { FetchLike };

export type PushPriority = 'min' | 'low' | 'default' | 'high' | 'urgent';

export interface PushMessage {
  /** Starts with "ACC alert" (Dave's instruction). Becomes the Title header. */
  title: string;
  /** The message body. Short, and free of file contents, code, prompts, tool input, tokens, paths, and URLs. */
  body: string;
  priority?: PushPriority;
  tags?: string[];
}

export interface PushSender {
  /** Sends one push. It never throws. */
  send(msg: PushMessage): Promise<void>;
}

const TITLE_MAX = 120;
const TAG_MAX = 20;
const BODY_MAX = 300;

/**
 * Strips control characters and anything outside printable ASCII, then caps
 * the length. ntfy rejects or mangles header values that are not ASCII.
 */
export function sanitizeHeaderValue(v: string, maxLen: number): string {
  // eslint-disable-next-line no-control-regex
  const ascii = v.replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim();
  // "..." is plain ASCII. ntfy headers must stay ASCII, so the ellipsis
  // character (which is not ASCII) would break the very thing this function
  // promises (Dave's fix of 2026-12-23).
  return ascii.length > maxLen ? `${ascii.slice(0, Math.max(0, maxLen - 3))}...` : ascii;
}

/** Sanitizes a project name for a push message: ASCII only, no slashes, capped length. */
export function sanitizeProjectName(name: string, maxLen = 60): string {
  const stripped = sanitizeHeaderValue(name, maxLen).replace(/[/\\]/g, '-');
  return stripped || 'a project';
}

export interface NtfySenderOptions {
  /** Reads the current settings. Returns null when push is off or unconfigured. */
  config: () => { serverUrl: string; topic: string; token: string | null } | null;
  fetch: FetchLike;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
  maxAttempts?: number;
  backoffMs?: number;
  /** Replaces the delay between retries, for tests. Defaults to a real wait. */
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Sends a push to one ntfy topic. Construct one per server/topic pair through NtfySenderOptions.config. */
export class NtfySender implements PushSender {
  private readonly maxAttempts: number;
  private readonly backoffMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;

  constructor(private readonly opts: NtfySenderOptions) {
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.backoffMs = opts.backoffMs ?? 500;
    this.sleep = opts.sleep ?? defaultSleep;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  async send(msg: PushMessage): Promise<void> {
    let cfg: { serverUrl: string; topic: string; token: string | null } | null;
    try {
      cfg = this.opts.config();
    } catch {
      return;
    }
    if (!cfg) return;

    const url = `${cfg.serverUrl.replace(/\/+$/, '')}/${encodeURIComponent(cfg.topic)}`;
    const title = sanitizeHeaderValue(msg.title, TITLE_MAX) || 'ACC alert';
    const headers: Record<string, string> = {
      Title: title,
      Priority: msg.priority ?? 'default',
      'Content-Type': 'text/plain; charset=utf-8',
    };
    if (msg.tags?.length) headers.Tags = msg.tags.map((t) => sanitizeHeaderValue(t, TAG_MAX)).join(',');
    if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
    const body = sanitizeHeaderValue(msg.body, BODY_MAX) || title;

    // Fail closed and quietly: never throw, never block alert handling, and
    // log exactly one line for the whole send, with no topic and no token.
    let lastReason: { status: number } | 'network' = 'network';
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      const result = await this.attempt(url, headers, body);
      if (result === true) return;
      lastReason = result;
      if (attempt < this.maxAttempts) await this.sleep(this.backoffMs * attempt);
    }
    this.opts.log?.(
      'push: send failed after retries',
      lastReason === 'network' ? { attempts: this.maxAttempts, reason: 'network' } : { attempts: this.maxAttempts, status: lastReason.status },
    );
  }

  /** One HTTP attempt. Returns true on a 2xx response, or the failure reason. Never throws. */
  private async attempt(url: string, headers: Record<string, string>, body: string): Promise<true | { status: number } | 'network'> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.opts.fetch(url, { method: 'POST', headers, body, signal: controller.signal });
      return res.ok ? true : { status: res.status };
    } catch {
      return 'network';
    } finally {
      clearTimeout(timer);
    }
  }
}

/** A sender that does nothing. Used while push is off or unconfigured, so wiring never has to check twice. */
export const noopSender: PushSender = {
  async send() {
    /* push is off */
  },
};
