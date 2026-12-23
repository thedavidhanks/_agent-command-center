// Estimated cost of ACC's own Claude calls (spec section 6.19, item 12, and
// section 6.20, item 12). Vertex returns tokens but no cost, so ACC prices the
// tokens itself.
//
// The prices are Anthropic's list prices in US dollars per million tokens, as
// published on 2026-12-10. Vertex AI bills Claude separately and may differ,
// especially on a regional endpoint. The numbers therefore estimate the cost.

interface Price {
  input: number;
  output: number;
}

/** Longest prefix wins. */
const PRICES: [prefix: string, price: Price][] = [
  ['claude-opus-5-6', { input: 4, output: 20 }],
  ['claude-opus-5-5', { input: 4, output: 20 }],
  ['claude-opus-5', { input: 5, output: 25 }],
  ['claude-opus-4', { input: 5, output: 25 }],
  ['claude-sonnet-5', { input: 2, output: 10 }],
  ['claude-sonnet-4', { input: 3, output: 15 }],
  ['claude-haiku-5-5', { input: 0.1, output: 0.5 }],
  ['claude-haiku-4-5', { input: 1, output: 5 }],
];

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

/** The estimated cost in dollars, or null for a model that ACC can't price. */
export function estimateCost(model: string, u: TokenUsage): number | null {
  const id = model.replace(/@.*$/, '');
  let best: Price | null = null;
  let bestLen = -1;
  for (const [prefix, price] of PRICES) {
    if (id.startsWith(prefix) && prefix.length > bestLen) {
      best = price;
      bestLen = prefix.length;
    }
  }
  if (!best) return null;
  const perToken = (p: number) => p / 1_000_000;
  return (
    u.inputTokens * perToken(best.input) +
    u.outputTokens * perToken(best.output) +
    (u.cacheReadTokens ?? 0) * perToken(best.input) * 0.1 +
    (u.cacheCreationTokens ?? 0) * perToken(best.input) * 1.25
  );
}
