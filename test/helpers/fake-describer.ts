import type { DescribeInput, DescribeOutput, ProjectDescriber } from '../../src/server/indexing/describer.js';

/** A describer that records its calls and derives keywords from the input text. */
export class FakeDescriber implements ProjectDescriber {
  calls: DescribeInput[] = [];
  inFlight = 0;
  maxInFlight = 0;
  failFor = new Set<string>();
  delayMs = 5;

  async describe(input: DescribeInput): Promise<DescribeOutput> {
    this.calls.push(input);
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await new Promise((r) => setTimeout(r, this.delayMs));
      if (this.failFor.has(input.relPath)) throw new Error(`fake failure for ${input.relPath}`);
      const keywords = input.text.includes('flights') ? ['travel', 'booking', 'flights'] : ['general'];
      return {
        description: `Fake description of ${input.relPath}.`,
        keywords,
        usage: { model: 'fake-haiku', inputTokens: input.text.length, outputTokens: 10 },
      };
    } finally {
      this.inFlight--;
    }
  }
}
