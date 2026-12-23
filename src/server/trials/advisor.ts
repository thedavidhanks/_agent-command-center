// The advisor (spec section 6.20, items 14 to 16). One Claude Opus call reads
// the usage records and helper prompts across all projects and proposes new
// agent definitions or model changes. Tests use a fake.
//
// The advisor cites the usage record IDs that show each pattern. ACC computes
// the evidence numbers itself from those records, so no count, cost, or time
// comes from the model. Like the judge, the call sets no `strict` flag,
// because the Vertex project's organization policy rejects structured
// outputs on claude-opus-5-5 (see review/vertex-call.ts). ACC checks the tool
// input in code instead.
import type { HelperGroup, SuggestionKind } from '../../shared/trials.js';
import type { StructuredCaller } from '../review/vertex-call.js';
import { AGENT_NAME } from '../review/project-agents.js';

export interface AdvisorSample {
  id: number;
  projectName: string | null;
  agentType: string;
  model: string | null;
  description: string | null;
  /** The helper prompt, cut. */
  prompt: string;
  outcome: string | null;
  costUsd: number | null;
  durationMs: number | null;
}

export interface AdvisorInput {
  groups: HelperGroup[];
  samples: AdvisorSample[];
  /** Agents that already exist: ACC project agents and catalog agents. */
  existingAgents: { name: string; description: string; model: string | null; where: string }[];
  /** Names of suggestions that are open or were dismissed, so the advisor repeats fewer of them. */
  earlierSuggestions: { name: string; kind: string; status: string; reason: string | null }[];
  models: { opus: string; sonnet: string; haiku: string };
}

export interface AdvisorSuggestionDraft {
  kind: SuggestionKind;
  name: string;
  description: string;
  prompt: string;
  tools: string[] | null;
  /** A model ID from settings. */
  model: string;
  targetAgentType: string | null;
  rationale: string;
  exampleUsageIds: number[];
}

export interface AdvisorOutput {
  suggestions: AdvisorSuggestionDraft[];
  /** Suggestions that ACC dropped, with a reason each, for the log. */
  dropped: string[];
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface AgentAdvisor {
  advise(input: AdvisorInput): Promise<AdvisorOutput>;
}

const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: 'null' }] });

export const ADVISOR_TOOL = {
  name: 'record_agent_suggestions',
  description: 'Record the agent suggestions. Call it once with every suggestion. An empty list means the records show no pattern worth a change.',
  input_schema: {
    type: 'object' as const,
    additionalProperties: false,
    required: ['suggestions'],
    properties: {
      suggestions: {
        type: 'array',
        maxItems: 10,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'name', 'description', 'prompt', 'tools', 'model', 'target_agent_type', 'rationale', 'example_usage_ids'],
          properties: {
            kind: { type: 'string', enum: ['new_agent', 'model_change'] },
            name: { type: 'string', description: 'Lowercase letters, digits, and hyphens. For a model change, the agent type that changes model.' },
            description: { type: 'string', description: 'When the lead should use the agent, in one or two plain sentences.' },
            prompt: { type: 'string', description: "The agent's system prompt." },
            tools: nullable({ type: 'array', items: { type: 'string' }, description: 'Claude Code tool names, such as Read, Grep, Glob, or Bash. Null inherits every tool.' }),
            model: { type: 'string', enum: ['haiku', 'sonnet', 'opus'] },
            target_agent_type: nullable({ type: 'string', description: 'For a model change: the agent type whose model changes.' }),
            rationale: { type: 'string', description: 'Why the change would save cost or time without costing Dave more of his time, in plain sentences.' },
            example_usage_ids: { type: 'array', items: { type: 'integer' }, description: 'The IDs of the usage records that show the pattern.' },
          },
        },
      },
    },
  },
};

export const ADVISOR_SYSTEM = `You advise Agent Command Center (ACC) on Claude Code helper agents across all of Dave's projects.
ACC records every helper call that a lead agent makes: its agent type, model, tokens, cost, time, prompt, and what happened next.
"used" means the lead used the result. "rerun" means the lead ran the helper again. "corrected" means Dave corrected the work afterwards.

Dave's priorities are his own time first, cost second, and speed third.

Look for two patterns:
1. Repeated helper work done by a general-purpose agent, such as evaluating a UI. Propose a new agent definition with kind new_agent.
2. An existing agent that runs on a model more expensive than its work seems to need. Propose kind model_change with a cheaper model.

Rules:
1. Propose a change only when at least two usage records show the pattern. Cite their IDs in example_usage_ids.
2. Cite only IDs from the records you were given. Cite every record that shows the pattern, not just a few.
3. A new agent needs a short lowercase name with hyphens, a description that tells the lead when to use it, a focused prompt, the smallest tool list that does the job, and the cheapest model that can likely do the work well.
4. For a model change, set target_agent_type to the agent type, set name to the same value, and pick a cheaper model. Write a prompt that states the agent's job, in case ACC does not know its definition.
5. Prefer a stronger model when results were often rerun or corrected. A cheaper model that fails costs Dave more time.
6. Do not propose an agent that already exists, and do not repeat an earlier suggestion unless the records give a new reason.
7. Write in plain, full sentences, one idea per sentence.
8. Call record_agent_suggestions exactly once. Use an empty list when nothing is worth a change.`;

function money(n: number | null): string {
  return n === null ? '?' : `$${n.toFixed(n < 0.1 ? 4 : 2)}`;
}

function minutes(ms: number | null): string {
  return ms === null ? '?' : `${(ms / 60_000).toFixed(1)} min`;
}

export function advisorUserMessage(input: AdvisorInput): string {
  const parts: string[] = [];
  parts.push(`<model_ids>\nhaiku = ${input.models.haiku}\nsonnet = ${input.models.sonnet}\nopus = ${input.models.opus}\n</model_ids>`);
  parts.push(
    `<helper_groups>\n${
      input.groups
        .map(
          (g) =>
            `- ${g.agentType} on ${g.model ?? 'unknown model'}: ${g.count} calls, median cost ${money(g.medianCostUsd)}, median time ${minutes(g.medianDurationMs)}, ` +
            `outcomes used ${g.outcomes.used}, rerun ${g.outcomes.rerun}, corrected ${g.outcomes.corrected}, unknown ${g.outcomes.unknown}.`,
        )
        .join('\n') || '(none)'
    }\n</helper_groups>`,
  );
  parts.push(
    `<existing_agents>\n${input.existingAgents.map((a) => `- ${a.name} (${a.where}, model ${a.model ?? 'default'}): ${a.description}`).join('\n') || '(none)'}\n</existing_agents>`,
  );
  parts.push(
    `<earlier_suggestions>\n${input.earlierSuggestions.map((s) => `- ${s.kind} ${s.name}: ${s.status}${s.reason ? `, because ${s.reason}` : ''}`).join('\n') || '(none)'}\n</earlier_suggestions>`,
  );
  parts.push(
    `<usage_records>\n${input.samples
      .map(
        (s) =>
          `#${s.id} | ${s.agentType} on ${s.model ?? '?'} | project ${s.projectName ?? '?'} | cost ${money(s.costUsd)} | time ${minutes(s.durationMs)} | outcome ${s.outcome ?? 'unknown'}\n` +
          `description: ${s.description ?? '(none)'}\nprompt: ${s.prompt}`,
      )
      .join('\n\n')}\n</usage_records>`,
  );
  return parts.join('\n\n');
}

export interface VertexAdvisorOptions {
  caller: StructuredCaller;
  model: () => string;
  maxTokens?: number;
}

export class VertexAgentAdvisor implements AgentAdvisor {
  constructor(private readonly opts: VertexAdvisorOptions) {}

  async advise(input: AdvisorInput): Promise<AdvisorOutput> {
    const model = this.opts.model();
    const out = await this.opts.caller.call({
      model,
      maxTokens: this.opts.maxTokens ?? 12000,
      system: ADVISOR_SYSTEM,
      tool: ADVISOR_TOOL,
      // Claude Opus 5.5 rejects a forced tool choice (see review/vertex-call.ts).
      toolChoice: 'auto',
      user: advisorUserMessage(input),
    });
    const parsed = parseAdvisorSuggestions(out.input, input);
    return { ...parsed, model: out.model, inputTokens: out.inputTokens, outputTokens: out.outputTokens, cacheReadTokens: out.cacheReadTokens, cacheCreationTokens: out.cacheCreationTokens };
  }
}

const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}(\([^()\n]{0,200}\))?$/;

/**
 * Checks the advisor's tool input strictly. A suggestion is dropped, with a
 * reason, when any of these fail:
 *   1. The kind is new_agent or model_change.
 *   2. The name is a valid agent name. A model change names an agent type
 *      that the records hold.
 *   3. The description and the prompt are not empty.
 *   4. The model is haiku, sonnet, or opus.
 *   5. At least two cited IDs are usage records from the input. Unknown IDs
 *      are removed.
 *   6. Every tool name looks like a Claude Code tool or rule.
 */
export function parseAdvisorSuggestions(raw: unknown, input: AdvisorInput): { suggestions: AdvisorSuggestionDraft[]; dropped: string[] } {
  const list = (raw as { suggestions?: unknown })?.suggestions;
  if (!Array.isArray(list)) throw new Error('The advisor returned no suggestions list.');
  const ids = new Map(input.samples.map((s) => [s.id, s]));
  const agentTypes = new Set(input.groups.map((g) => g.agentType));
  const out: AdvisorSuggestionDraft[] = [];
  const dropped: string[] = [];
  const seen = new Set<string>();
  for (const item of list.slice(0, 10) as Record<string, unknown>[]) {
    if (!item || typeof item !== 'object') continue;
    const str = (v: unknown, n: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : '');
    const kind = item.kind === 'new_agent' || item.kind === 'model_change' ? item.kind : null;
    const target = str(item.target_agent_type, 100) || null;
    // A model change keeps the agent type's own spelling, such as "Explore".
    const name = kind === 'model_change' ? (target ?? str(item.name, 64)) : str(item.name, 64).toLowerCase();
    const label = name || '(no name)';
    if (!kind) {
      dropped.push(`The suggestion ${label} has an unknown kind.`);
      continue;
    }
    if (!AGENT_NAME.test(name) && !(kind === 'model_change' && agentTypes.has(name))) {
      dropped.push(`The suggestion ${label} has a name that Claude Code does not accept.`);
      continue;
    }
    if (kind === 'model_change' && !agentTypes.has(target ?? name)) {
      dropped.push(`The model change ${label} names an agent type that the records do not hold.`);
      continue;
    }
    const description = str(item.description, 2000);
    const prompt = str(item.prompt, 20000);
    if (!description || !prompt) {
      dropped.push(`The suggestion ${label} lacks a description or a prompt.`);
      continue;
    }
    const alias = item.model === 'haiku' || item.model === 'sonnet' || item.model === 'opus' ? item.model : null;
    if (!alias) {
      dropped.push(`The suggestion ${label} names no model that ACC knows.`);
      continue;
    }
    const cited = [...new Set((Array.isArray(item.example_usage_ids) ? item.example_usage_ids : []).map(Number).filter((n) => Number.isInteger(n) && ids.has(n)))];
    if (cited.length < 2) {
      dropped.push(`The suggestion ${label} cites fewer than two usage records that ACC gave it.`);
      continue;
    }
    let tools: string[] | null = null;
    if (Array.isArray(item.tools)) {
      const t = item.tools.filter((x): x is string => typeof x === 'string').map((x) => x.trim());
      if (t.some((x) => !TOOL_NAME.test(x))) {
        dropped.push(`The suggestion ${label} names a tool that does not look like a Claude Code tool.`);
        continue;
      }
      tools = [...new Set(t)].slice(0, 30);
      if (!tools.length) tools = null;
    }
    const key = `${kind}:${name}:${alias}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind,
      name,
      description,
      prompt,
      tools,
      model: input.models[alias],
      targetAgentType: kind === 'model_change' ? (target ?? name) : null,
      rationale: str(item.rationale, 4000) || 'The advisor gave no reason.',
      exampleUsageIds: cited,
    });
  }
  return { suggestions: out, dropped };
}

/** Used under Vitest and when no Vertex project is set. */
export class UnavailableAdvisor implements AgentAdvisor {
  constructor(private readonly why: string) {}
  async advise(): Promise<AdvisorOutput> {
    throw new Error(this.why);
  }
}
