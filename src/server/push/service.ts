// The phone push service (Phase 7, milestone M25, GitHub issue #1). It wraps
// the settings file and the ntfy sender, the way AsanaService and
// BitbucketService wrap their own token files and clients.
//
// No log line, error message, or route response ever holds the topic or the
// token. A route may report only whether a topic and a token are configured,
// and at most the topic's last 3 characters (see src/shared/push.ts).
import type { PushSettingsInput, PushStatus, PushTestResult } from '../../shared/push.js';
import { NtfySender, type FetchLike, type PushMessage, type PushSender } from './sender.js';
import { PushStore } from './store.js';

export interface PushServiceOptions {
  dataDir: string;
  fetch: FetchLike;
  now?: () => Date;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export class PushService {
  readonly store: PushStore;
  private readonly sender: PushSender;
  private readonly now: () => Date;

  constructor(private readonly opts: PushServiceOptions) {
    this.now = opts.now ?? (() => new Date());
    this.store = new PushStore(opts.dataDir, this.now);
    this.sender = new NtfySender({
      config: () => this.senderConfig(),
      fetch: opts.fetch,
      log: opts.log,
    });
  }

  private senderConfig(): { serverUrl: string; topic: string; token: string | null } | null {
    const rec = this.store.get();
    if (!rec.enabled || !rec.topic) return null;
    return { serverUrl: rec.serverUrl, topic: rec.topic, token: rec.token };
  }

  /** The settings without the topic or the token. */
  status(): PushStatus {
    return this.store.status();
  }

  save(input: PushSettingsInput): PushStatus {
    this.store.save(input);
    return this.status();
  }

  remove(): boolean {
    return this.store.remove();
  }

  /** Sends a push only when the channel is on and a topic is saved. Never throws (see NtfySender). */
  send(msg: PushMessage): Promise<void> {
    return this.sender.send(msg);
  }

  /** Sends a literal test push, regardless of the on/off switch, so Dave can check the topic before turning it on. */
  async test(): Promise<PushTestResult> {
    const rec = this.store.get();
    if (!rec.topic) return { ok: false, message: 'Save a push topic first.' };
    const at = this.now().toISOString();
    let ok = true;
    const probingFetch: FetchLike = async (url, init) => {
      try {
        const res = await this.opts.fetch(url, init);
        ok = res.ok;
        return res;
      } catch (err) {
        ok = false;
        throw err;
      }
    };
    const probe = new NtfySender({ config: () => ({ serverUrl: rec.serverUrl, topic: rec.topic!, token: rec.token }), fetch: probingFetch, maxAttempts: 1 });
    await probe.send({ title: 'ACC alert: test push', body: 'This is a test push from Agent Command Center.', priority: 'default', tags: ['white_check_mark'] });
    const message = ok ? 'ACC sent a test push. Check your phone.' : 'ACC could not send the test push. Check the server address, the topic, and the token.';
    this.store.setLastTest({ ok, at, message });
    this.opts.log?.('push: test sent', { ok });
    return { ok, message };
  }
}
