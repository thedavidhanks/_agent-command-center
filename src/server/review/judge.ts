// The judge (spec section 6.19, items 8 to 12). One Claude Opus call reviews
// one flagged conversation and returns structured findings. Tests use a fake.
import { FINDING_CAUSES, PROPOSAL_KINDS, SIGN_KINDS, type FindingCause, type ProposalKind, type ProposedChange, type SignKind } from '../../shared/review.js';
import type { StructuredCaller } from './vertex-call.js';

/** Everything the judge reads (spec section 6.19, item 9). */
export interface JudgeInput {
  project: { id: number; name: string; relPath: string };
  /** The conversation as numbered lines. Large tool outputs are cut. */
  transcript: string;
  /** IDs of the messages that the transcript shows. The judge may cite only these. */
  messageIds: number[];
  globalClaudeMd: string | null;
  globalStyleExamples: string | null;
  /** Which copy of the global files the judge saw (spec section 6.19, item 9.2, milestone M18). */
  globalFilesSource?: string;
  projectClaudeMd: string | null;
  projectSettings: string | null;
  projectRules: string[];
  projectPermissionRules: { behavior: string; rule: string }[];
  projectAgents: { kind: string; name: string; description: string }[];
  task: { name: string; description: string | null; doneCriteria: string | null; link: string | null } | null;
  signs: { kind: SignKind; messageId: number | null; detail: string }[];
  flags: { id: number; messageId: number | null; reason: string | null }[];
  dismissed: { summary: string; reason: string | null; proposal: string | null }[];
}

export interface JudgeFinding {
  whatWentWrong: string;
  messageIds: number[];
  cause: FindingCause;
  signKind: SignKind | null;
  flagIds: number[];
  /** Null means "no change". */
  proposal: ProposedChange | null;
}

export interface JudgeOutput {
  findings: JudgeFinding[];
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface ConversationJudge {
  judge(input: JudgeInput): Promise<JudgeOutput>;
}

const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: 'null' }] });

/** The judge's tool. Every field is required and nullable where it may be empty. parseJudgeFindings checks the input. */
export const JUDGE_TOOL = {
  name: 'record_findings',
  description: 'Record what went wrong in the conversation. Call it once with every finding. An empty list means nothing went wrong.',
  input_schema: {
    type: 'object' as const,
    additionalProperties: false,
    required: ['findings'],
    properties: {
      findings: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['what_went_wrong', 'message_ids', 'cause', 'sign_kind', 'flag_ids', 'proposed_change'],
          properties: {
            what_went_wrong: { type: 'string', description: 'What went wrong, in one or two plain sentences.' },
            message_ids: { type: 'array', items: { type: 'integer' }, description: 'The IDs (the #numbers) of the messages that show it.' },
            cause: { type: 'string', enum: [...FINDING_CAUSES] },
            sign_kind: nullable({ type: 'string', enum: [...SIGN_KINDS] }),
            flag_ids: { type: 'array', items: { type: 'integer' }, description: "IDs of Dave's flags that this finding explains." },
            proposed_change: nullable({
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'summary', 'text', 'behavior', 'rule', 'name', 'description', 'tools', 'model', 'replace_text'],
              properties: {
                kind: { type: 'string', enum: [...PROPOSAL_KINDS] },
                summary: { type: 'string', description: 'One plain sentence that says what the change does.' },
                text: nullable({ type: 'string' }),
                behavior: nullable({ type: 'string', enum: ['allow', 'deny'] }),
                rule: nullable({ type: 'string' }),
                name: nullable({ type: 'string' }),
                description: nullable({ type: 'string' }),
                tools: nullable({ type: 'array', items: { type: 'string' } }),
                model: nullable({ type: 'string' }),
                replace_text: nullable({ type: 'string' }),
              },
            }),
          },
        },
      },
    },
  },
};

export const JUDGE_SYSTEM = `You review one conversation between Dave and a Claude Code agent that Agent Command Center (ACC) ran.
A script or Dave flagged the conversation. Find what went wrong and why, and propose the smallest change that would prevent it next time.

Rules:
1. Report only real problems that the transcript shows. Cite the #IDs of the messages that show each one.
2. Pick the likely cause: missing_instruction, wrong_instruction, missing_tool_or_permission, ignored_rule (the agent ignored a rule it had), or unclear_request (Dave's request was unclear).
3. Set sign_kind to the warning sign that the finding explains, or null.
4. Set flag_ids to the IDs of Dave's flags that the finding explains.
5. Set proposed_change to null when the cause was a one-time mistake that no rule would prevent.
6. Otherwise pick one target:
   a. project_rule: an instruction that ACC adds to every ACC session in this project. Put it in text. Prefer this target for project-specific advice.
   b. project_permission_rule: a Claude Code allow or deny rule, such as Bash(npm test:*). Set behavior and rule.
   c. project_agent or project_skill: a new helper agent or skill for this project. Set name, description, text (its prompt), and optionally tools and model.
   d. permission_bundle: add a rule to a named bundle in ACC's catalog. Set name, behavior, and rule.
   e. global_claude_md or global_style_examples: a change to Dave's own instruction files, which apply to every project. Use these only for problems that are not about this project. Put the exact text to add in text. To change existing text, put the exact current text in replace_text.
   f. plugin_skill or plugin_agent: a change to a skill or agent inside a plugin. Set name to the plugin or skill, and describe the change in text.
7. Leave every field that the target does not use as null.
8. Do not repeat a finding that Dave already dismissed, unless the transcript gives a new reason.
9. Write in plain, full sentences, one idea per sentence.
10. Call record_findings exactly once. Use an empty list when nothing went wrong.`;

/** Builds the judge's user message from its inputs. */
export function judgeUserMessage(input: JudgeInput): string {
  const parts: string[] = [];
  const section = (name: string, body: string | null | undefined) => {
    parts.push(`<${name}>\n${body && body.trim() ? body.trim() : '(none)'}\n</${name}>`);
  };
  section('project', `${input.project.name} (${input.project.relPath})`);
  if (input.task) {
    section(
      'task',
      [
        `Name: ${input.task.name}`,
        `Description: ${input.task.description ?? '(none)'}`,
        `What done looks like: ${input.task.doneCriteria ?? '(none)'}`,
        `Link: ${input.task.link ?? '(none)'}`,
      ].join('\n'),
    );
  } else {
    section('task', 'The conversation has no task.');
  }
  if (input.globalFilesSource) section('global_files_source', input.globalFilesSource);
  section('global_claude_md', input.globalClaudeMd);
  section('global_style_examples', input.globalStyleExamples);
  section('project_claude_md', input.projectClaudeMd);
  section('project_claude_settings', input.projectSettings);
  section('acc_project_rules', input.projectRules.map((r, i) => `${i + 1}. ${r}`).join('\n'));
  section('acc_project_permission_rules', input.projectPermissionRules.map((r) => `${r.behavior}: ${r.rule}`).join('\n'));
  section('acc_project_agents', input.projectAgents.map((a) => `${a.kind} ${a.name}: ${a.description}`).join('\n'));
  section('warning_signs', input.signs.map((s) => `- ${s.kind} at #${s.messageId ?? '?'}: ${s.detail}`).join('\n'));
  section('daves_flags', input.flags.map((f) => `- flag ${f.id} at #${f.messageId ?? '?'}: ${f.reason ?? '(no reason)'}`).join('\n'));
  section(
    'dismissed_findings',
    input.dismissed.map((d) => `- ${d.summary}${d.proposal ? ` Proposed: ${d.proposal}` : ''} Dismissed because: ${d.reason ?? '(no reason given)'}`).join('\n'),
  );
  section('conversation', input.transcript);
  return parts.join('\n\n');
}

export interface VertexJudgeOptions {
  caller: StructuredCaller;
  /** Returns the Opus model ID from settings (spec section 6.20, items 9 and 10). */
  model: () => string;
  maxTokens?: number;
}

export class VertexConversationJudge implements ConversationJudge {
  constructor(private readonly opts: VertexJudgeOptions) {}

  async judge(input: JudgeInput): Promise<JudgeOutput> {
    const model = this.opts.model();
    const out = await this.opts.caller.call({
      model,
      maxTokens: this.opts.maxTokens ?? 16000,
      system: JUDGE_SYSTEM,
      tool: JUDGE_TOOL,
      // Claude Opus 5.5 rejects a forced tool choice (see vertex-call.ts).
      toolChoice: 'auto',
      user: judgeUserMessage(input),
    });
    return {
      findings: parseJudgeFindings(out.input, new Set(input.messageIds), new Set(input.flags.map((f) => f.id))),
      model: out.model,
      inputTokens: out.inputTokens,
      outputTokens: out.outputTokens,
      cacheReadTokens: out.cacheReadTokens,
      cacheCreationTokens: out.cacheCreationTokens,
    };
  }
}

/** Checks the judge's tool input. Unknown message and flag IDs are dropped. */
export function parseJudgeFindings(raw: unknown, messageIds: Set<number>, flagIds: Set<number>): JudgeFinding[] {
  const list = (raw as { findings?: unknown })?.findings;
  if (!Array.isArray(list)) throw new Error('The judge returned no findings list.');
  const out: JudgeFinding[] = [];
  for (const f of list as Record<string, unknown>[]) {
    if (!f || typeof f !== 'object') continue;
    const what = typeof f.what_went_wrong === 'string' ? f.what_went_wrong.trim() : '';
    if (!what) continue;
    const cause = (FINDING_CAUSES as readonly string[]).includes(f.cause as string) ? (f.cause as FindingCause) : 'missing_instruction';
    const sign = (SIGN_KINDS as readonly string[]).includes(f.sign_kind as string) ? (f.sign_kind as SignKind) : null;
    const ids = (Array.isArray(f.message_ids) ? f.message_ids : []).map(Number).filter((n) => messageIds.has(n));
    const flags = (Array.isArray(f.flag_ids) ? f.flag_ids : []).map(Number).filter((n) => flagIds.has(n));
    out.push({
      whatWentWrong: what.slice(0, 2000),
      messageIds: [...new Set(ids)],
      cause,
      signKind: sign,
      flagIds: [...new Set(flags)],
      proposal: parseProposal(f.proposed_change),
    });
  }
  return out;
}

export function parseProposal(raw: unknown): ProposedChange | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  if (!(PROPOSAL_KINDS as readonly string[]).includes(p.kind as string)) return null;
  const str = (v: unknown, n = 20000) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
  const behavior = p.behavior === 'allow' || p.behavior === 'deny' ? p.behavior : null;
  const tools = Array.isArray(p.tools) ? p.tools.filter((t): t is string => typeof t === 'string').slice(0, 50) : null;
  return {
    kind: p.kind as ProposalKind,
    summary: str(p.summary, 1000) ?? 'The judge proposed a change.',
    text: str(p.text),
    behavior,
    rule: str(p.rule, 1000),
    name: str(p.name, 200),
    description: str(p.description, 2000),
    tools,
    model: str(p.model, 100),
    replaceText: str(p.replace_text ?? p.replaceText),
  };
}

/** Used under Vitest and when no Vertex project is set. */
export class UnavailableJudge implements ConversationJudge {
  constructor(private readonly why: string) {}
  async judge(): Promise<JudgeOutput> {
    throw new Error(this.why);
  }
}
