// Opt-in live test of the ntfy push sender (Phase 7, milestone M25, GitHub
// issue #1). It runs only when ACC_LIVE_PUSH=1 and ACC_PUSH_TEST_TOPIC are
// both set, and it never reads or looks up Dave's real topic: the topic
// comes only from ACC_PUSH_TEST_TOPIC, a throwaway topic picked for this
// test. It sends exactly one real push and nothing else.
//
// Run it yourself only if you own a real ntfy topic to test with, for
// example: ACC_LIVE_PUSH=1 ACC_PUSH_TEST_TOPIC=your-test-topic npx vitest run test/live-push.test.ts
import { describe, expect, it } from 'vitest';
import { NtfySender } from '../src/server/push/sender.js';

const live = process.env.ACC_LIVE_PUSH === '1' && Boolean(process.env.ACC_PUSH_TEST_TOPIC);

describe.skipIf(!live)('live push through ntfy', () => {
  it('sends one real test push', async () => {
    const topic = process.env.ACC_PUSH_TEST_TOPIC!;
    const serverUrl = process.env.ACC_PUSH_TEST_SERVER_URL?.trim() || 'https://ntfy.sh';
    let ok = false;
    const sender = new NtfySender({
      config: () => ({ serverUrl, topic, token: process.env.ACC_PUSH_TEST_TOKEN || null }),
      fetch: async (url, init) => {
        const res = await fetch(url, init as RequestInit);
        ok = res.ok;
        return { ok: res.ok, status: res.status, json: () => res.json(), text: () => res.text() };
      },
      maxAttempts: 1,
    });
    await sender.send({ title: 'ACC alert: live test', body: 'A live test push from the ACC test suite.', priority: 'default', tags: ['white_check_mark'] });
    expect(ok).toBe(true);
  }, 30_000);
});
