// The correction classifier (spec section 6.19, item 4.2, and section 6.20,
// item 9). One small-model call classifies one of Dave's messages as a
// correction or not. Tests use a fake, so they never call Vertex.
import type { StructuredCaller } from './vertex-call.js';

export interface ClassifyInput {
  /** The lead's last text before Dave's message. It may be empty. */
  agentText: string;
  daveText: string;
}

export interface ClassifyOutput {
  isCorrection: boolean;
  reason: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export interface CorrectionClassifier {
  classify(input: ClassifyInput): Promise<ClassifyOutput>;
}

export const CLASSIFY_TOOL = {
  name: 'record_classification',
  description: "Record whether the person's message corrects the agent.",
  input_schema: {
    type: 'object' as const,
    properties: {
      is_correction: {
        type: 'boolean',
        description: 'True when the message says the agent did something wrong, misunderstood, or must redo or undo work.',
      },
      reason: { type: 'string', description: 'One short sentence that explains the choice.' },
    },
    required: ['is_correction', 'reason'],
    additionalProperties: false,
  },
};

export const CLASSIFY_SYSTEM = `You read one message that a person sent to a coding agent, and the agent's reply just before it.
Decide whether the person's message corrects the agent.

A correction says the agent got something wrong. Examples: it misunderstood the request, did the wrong thing, broke a rule, used the wrong tool or file, or must undo or redo work.
These are not corrections: a new request, a follow-up step, an answer to the agent's question, thanks, approval, or more detail that the agent could not have known.

Call record_classification once.`;

export interface VertexClassifierOptions {
  caller: StructuredCaller;
  /** Returns the Haiku model ID from settings. */
  model: () => string;
}

export class VertexCorrectionClassifier implements CorrectionClassifier {
  constructor(private readonly opts: VertexClassifierOptions) {}

  async classify(input: ClassifyInput): Promise<ClassifyOutput> {
    const model = this.opts.model();
    const agent = input.agentText.trim() || '(The agent wrote no text before this message.)';
    const out = await this.opts.caller.call({
      model,
      maxTokens: 300,
      system: CLASSIFY_SYSTEM,
      tool: CLASSIFY_TOOL,
      user: `<agent_reply>\n${clip(agent, 4000)}\n</agent_reply>\n\n<person_message>\n${clip(input.daveText, 4000)}\n</person_message>`,
    });
    const v = out.input as { is_correction?: unknown; reason?: unknown };
    if (typeof v.is_correction !== 'boolean') throw new Error('The classifier returned no is_correction value.');
    return {
      isCorrection: v.is_correction,
      reason: typeof v.reason === 'string' ? v.reason.slice(0, 500) : '',
      model: out.model,
      inputTokens: out.inputTokens,
      outputTokens: out.outputTokens,
    };
  }
}

/** Used under Vitest and when no Vertex project is set. Every call fails, so nothing is cached. */
export class UnavailableClassifier implements CorrectionClassifier {
  constructor(private readonly why: string) {}
  async classify(): Promise<ClassifyOutput> {
    throw new Error(this.why);
  }
}

function clip(text: string, n: number): string {
  return text.length > n ? `${text.slice(0, n)}...` : text;
}
