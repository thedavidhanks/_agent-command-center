// The model call that describes a project (spec section 6.3, item 2).
//
// The indexer depends only on the ProjectDescriber interface, so tests use a
// fake and never call Vertex.
import { AnthropicVertex } from '@anthropic-ai/vertex-sdk';
import type { ProjectKind } from '../../shared/types.js';

export interface DescribeInput {
  name: string;
  relPath: string;
  kind: ProjectKind;
  text: string;
}

export interface DescribeOutput {
  description: string;
  keywords: string[];
  usage?: { model: string; inputTokens: number; outputTokens: number };
}

export interface ProjectDescriber {
  describe(input: DescribeInput): Promise<DescribeOutput>;
}

export const DESCRIBE_TOOL = {
  name: 'record_project',
  description: 'Record the description and search keywords for one project folder.',
  input_schema: {
    type: 'object' as const,
    properties: {
      description: {
        type: 'string',
        description: 'One plain paragraph of two to four sentences that says what the project is for and what it contains.',
      },
      keywords: {
        type: 'array',
        items: { type: 'string' },
        minItems: 10,
        maxItems: 30,
        description: 'About 20 lowercase search words or short phrases.',
      },
    },
    required: ['description', 'keywords'],
  },
};

export const SYSTEM_PROMPT = `You index project folders for a personal search box. The owner searches with a few words from memory. Those words are often not in the folder name.

Read the material about one folder. Then call record_project with:
1. A description of one paragraph. Say what the project is for, what it does, and what it contains. Use plain words.
2. About 20 keywords. Choose the words a person would type when looking for this project. Include:
   a. the main subject and its common synonyms,
   b. the tasks and activities the project helps with, as verbs and nouns (for a travel project: booking, flights, hotels, itinerary, trip planning),
   c. tools, services, platforms, and languages it uses,
   d. people, places, or organizations that are central to it.
Use lowercase. Prefer single words, and use short phrases only when needed. Do not include filler words such as "project", "folder", "code", "files", "claude", or "assistant" unless they are central to the subject.`;

export interface VertexDescriberOptions {
  projectId: string;
  region: string;
  /** Returns the current Haiku model ID from settings. */
  model: () => string;
  client?: AnthropicVertex;
}

/** Cleans the model's keywords: lowercase, trimmed, unique, at most 30. */
export function cleanKeywords(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const k of raw) {
    if (typeof k !== 'string') continue;
    const word = k.toLowerCase().replace(/\s+/g, ' ').trim();
    if (word && word.length <= 60) seen.add(word);
  }
  return [...seen].slice(0, 30);
}

export class VertexDescriber implements ProjectDescriber {
  private readonly client: AnthropicVertex;

  constructor(private readonly opts: VertexDescriberOptions) {
    this.client = opts.client ?? new AnthropicVertex({ projectId: opts.projectId, region: opts.region });
  }

  async describe(input: DescribeInput): Promise<DescribeOutput> {
    const model = this.opts.model();
    const response = await this.client.messages.create({
      model,
      max_tokens: 800,
      system: SYSTEM_PROMPT,
      tools: [DESCRIBE_TOOL],
      tool_choice: { type: 'tool', name: DESCRIBE_TOOL.name },
      messages: [
        {
          role: 'user',
          content: `Project kind: ${input.kind}\n\n${input.text}`,
        },
      ],
    });
    const block = response.content.find((b) => b.type === 'tool_use');
    if (!block || block.type !== 'tool_use') throw new Error('The model did not call record_project');
    const out = block.input as { description?: unknown; keywords?: unknown };
    const description = typeof out.description === 'string' ? out.description.trim() : '';
    const keywords = cleanKeywords(out.keywords);
    if (!description) throw new Error('The model returned an empty description');
    return {
      description,
      keywords,
      usage: {
        model: response.model ?? model,
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      },
    };
  }
}

/** Used when no Vertex project is configured. Every call fails with a clear message. */
export class UnconfiguredDescriber implements ProjectDescriber {
  async describe(): Promise<DescribeOutput> {
    throw new Error('ANTHROPIC_VERTEX_PROJECT_ID is not set, so the indexer cannot call Claude');
  }
}
