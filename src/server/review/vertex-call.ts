// One structured Claude call through @anthropic-ai/vertex-sdk (spec section
// 6.20, item 9). The classifier and the judge both use it.
//
// The model returns its answer by calling one tool with a JSON schema.
//   1. "forced" names the tool in tool_choice. Claude Haiku 4.5 accepts it.
//   2. "auto" lets the model choose, and the system prompt tells it to call
//      the tool. Newer models, such as Claude Opus 5.5, reject a forced tool
//      choice with a 400, so the judge uses "auto".
//   3. ACC never sets `strict: true` on the tool. Vertex counts strict tools
//      as structured outputs, and the Vertex project's organization policy
//      rejects structured outputs for claude-opus-5-5 with a 400 (found by
//      the live test on 2026-12-23). ACC checks the tool input itself instead.
import type { AnthropicVertex } from '@anthropic-ai/vertex-sdk';
import { VertexClients, type VertexTarget } from '../vertex-target.js';

export interface StructuredTool {
  name: string;
  description: string;
  input_schema: { type: 'object'; [key: string]: unknown };
}

export interface StructuredCallInput {
  model: string;
  system: string;
  user: string;
  tool: StructuredTool;
  maxTokens: number;
  /** "forced" names the tool in tool_choice. "auto" asks for it in the prompt. The default is "forced". */
  toolChoice?: 'forced' | 'auto';
}

export interface StructuredCallOutput {
  input: unknown;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export class StructuredCaller {
  private readonly clients: VertexClients;

  /** @param target A fixed target, or a function that names the current one at each call. */
  constructor(
    target: VertexTarget | null | (() => VertexTarget | null),
    private readonly client?: AnthropicVertex,
  ) {
    this.clients = new VertexClients(typeof target === 'function' ? target : () => target);
  }

  private getClient(): AnthropicVertex {
    return this.client ?? this.clients.get();
  }

  async call(input: StructuredCallInput): Promise<StructuredCallOutput> {
    if (input.toolChoice === 'auto') return this.once(input, false);
    try {
      return await this.once(input, true);
    } catch (err) {
      // A model that rejects a forced tool choice gets one more try with "auto".
      if (!rejectsForcedToolChoice(err)) throw err;
      return await this.once(input, false);
    }
  }

  private async once(input: StructuredCallInput, forced: boolean): Promise<StructuredCallOutput> {
    const tool = input.tool;
    const system = forced
      ? input.system
      : `${input.system}\n\nAnswer only by calling the ${input.tool.name} tool exactly once. Do not answer in plain text.`;
    const response = await this.getClient().messages.create({
      model: input.model,
      max_tokens: input.maxTokens,
      system,
      tools: [tool as never],
      tool_choice: forced ? { type: 'tool', name: input.tool.name } : { type: 'auto' },
      messages: [{ role: 'user', content: input.user }],
    });
    const stop = response.stop_reason as string | null;
    if (stop === 'schema_enforcement_failed') throw new Error('The model output did not match the schema.');
    if (stop === 'refusal') throw new Error('The model declined the request.');
    const block = response.content.find((b) => b.type === 'tool_use' && b.name === input.tool.name);
    if (!block || block.type !== 'tool_use') throw new Error(`The model did not call ${input.tool.name}.`);
    const usage = response.usage as {
      input_tokens: number;
      output_tokens: number;
      cache_read_input_tokens?: number | null;
      cache_creation_input_tokens?: number | null;
    };
    return {
      input: block.input,
      model: response.model ?? input.model,
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
    };
  }
}

/** A 400 whose message names tool_choice. The SDK's error classes live in a package that ACC does not depend on directly. */
function rejectsForcedToolChoice(err: unknown): boolean {
  const e = err as { status?: unknown; message?: unknown };
  return e?.status === 400 && typeof e.message === 'string' && /tool_choice/i.test(e.message);
}
