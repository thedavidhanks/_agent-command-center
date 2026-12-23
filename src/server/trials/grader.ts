// Grading a trial run (spec section 6.20, item 26). The judge model grades
// each run as pass, partial, or fail and gives a reason. It compares the
// run's output with the original helper's output and with what the lead did
// next in the original conversation. Tests use a fake.
//
// The grader reuses the judge's call path: Claude Opus through
// @anthropic-ai/vertex-sdk with an automatic tool choice and no `strict` flag
// (see review/vertex-call.ts). ACC checks the tool input in code.
import type { StructuredCaller } from '../review/vertex-call.js';

export interface GradeInput {
  agent: { name: string; description: string; prompt: string };
  /** The case: the original helper prompt. */
  prompt: string;
  originalOutput: string | null;
  /** What the lead did next in the original conversation. */
  leadNext: string | null;
  originalOutcome: string | null;
  run: {
    model: string;
    output: string | null;
    resultSubtype: string | null;
    changedFiles: string[];
    /** The run's diff in the scratch checkout, cut. */
    diff?: string | null;
    denied: { tool: string; command: string | null; reason: string }[];
    error: string | null;
  };
}

export type Grade = 'pass' | 'partial' | 'fail';

export interface GradeOutput {
  grade: Grade;
  reason: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface RunGrader {
  grade(input: GradeInput): Promise<GradeOutput>;
}

export const GRADE_TOOL = {
  name: 'record_grade',
  description: 'Record the grade of one trial run. Call it exactly once.',
  input_schema: {
    type: 'object' as const,
    additionalProperties: false,
    required: ['grade', 'reason'],
    properties: {
      grade: { type: 'string', enum: ['pass', 'partial', 'fail'] },
      reason: { type: 'string', description: 'Why, in one to three plain sentences.' },
    },
  },
};

export const GRADE_SYSTEM = `You grade one run of a Claude Code helper agent in an agent trial that Agent Command Center (ACC) runs.
The trial replays a past helper request in a scratch copy of the repo at the same commit. It runs without credentials, so pushes and other writes to outside systems are denied on purpose.

Grade the run:
1. pass: the run did what the request asked about as well as the original helper did, and the lead could have used its result the same way.
2. partial: the run did part of the job, or its result would need a rerun or a correction before the lead could use it.
3. fail: the run did not do the job, gave a wrong answer, or stopped early.

Rules:
1. Judge the result, not the style. A shorter answer that holds the same facts can pass.
2. Use the original output and what the lead did next as the reference. If the lead reran the helper or Dave corrected the work, the original was not perfect, so do not require the run to repeat its mistakes.
3. A denied push or a denied write to an outside system does not count against the run when the rest of the job is done.
4. Write the reason in plain, full sentences, one idea per sentence.
5. Call record_grade exactly once.`;

function section(name: string, body: string | null | undefined, max = 20_000): string {
  const text = body && body.trim() ? body.trim() : '(none)';
  return `<${name}>\n${text.length > max ? `${text.slice(0, max)}\n[... ${text.length - max} more characters cut ...]` : text}\n</${name}>`;
}

export function gradeUserMessage(input: GradeInput): string {
  return [
    section('agent', `Name: ${input.agent.name}\nDescription: ${input.agent.description}\n\n${input.agent.prompt}`, 8000),
    section('request', input.prompt),
    section('original_output', input.originalOutput),
    section('what_the_lead_did_next', input.leadNext, 6000),
    section('original_outcome', input.originalOutcome),
    section(
      'trial_run',
      [
        `Model: ${input.run.model}`,
        `Ended with: ${input.run.resultSubtype ?? 'unknown'}`,
        input.run.error ? `Error: ${input.run.error}` : null,
        `Changed files: ${input.run.changedFiles.length ? input.run.changedFiles.join(', ') : '(none)'}`,
        `Denied commands: ${input.run.denied.length ? input.run.denied.map((d) => `${d.tool} ${d.command ?? ''} (${d.reason})`).join('; ') : '(none)'}`,
        '',
        'Output:',
        input.run.output ?? '(no output)',
        input.run.diff ? `\nDiff of the changed files:\n${input.run.diff}` : null,
      ]
        .filter((x) => x !== null)
        .join('\n'),
    ),
  ].join('\n\n');
}

/** Checks the grader's tool input. Anything but pass, partial, or fail is refused. */
export function parseGrade(raw: unknown): { grade: Grade; reason: string } {
  const r = raw as { grade?: unknown; reason?: unknown };
  if (r?.grade !== 'pass' && r?.grade !== 'partial' && r?.grade !== 'fail') throw new Error('The grader returned no valid grade.');
  const reason = typeof r.reason === 'string' && r.reason.trim() ? r.reason.trim().slice(0, 2000) : 'The grader gave no reason.';
  return { grade: r.grade, reason };
}

export interface VertexGraderOptions {
  caller: StructuredCaller;
  model: () => string;
  maxTokens?: number;
}

export class VertexRunGrader implements RunGrader {
  constructor(private readonly opts: VertexGraderOptions) {}

  async grade(input: GradeInput): Promise<GradeOutput> {
    const model = this.opts.model();
    const out = await this.opts.caller.call({
      model,
      maxTokens: this.opts.maxTokens ?? 2000,
      system: GRADE_SYSTEM,
      tool: GRADE_TOOL,
      toolChoice: 'auto',
      user: gradeUserMessage(input),
    });
    return { ...parseGrade(out.input), model: out.model, inputTokens: out.inputTokens, outputTokens: out.outputTokens, cacheReadTokens: out.cacheReadTokens, cacheCreationTokens: out.cacheCreationTokens };
  }
}

export class UnavailableGrader implements RunGrader {
  constructor(private readonly why: string) {}
  async grade(): Promise<GradeOutput> {
    throw new Error(this.why);
  }
}
