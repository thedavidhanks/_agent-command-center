// Opt-in live test of the review module's structured output (milestone M12,
// spec section 6.19, items 4.2 and 10, and section 6.20, item 9).
//
// It runs only when ACC_LIVE=1. It makes two small Vertex calls:
//   1. The correction classifier on claude-haiku-4-5 with one synthetic message.
//   2. The judge on claude-opus-5-5 with a short synthetic conversation.
// It reads no real conversation and writes nothing.
import { describe, expect, it } from 'vitest';
import { VertexCorrectionClassifier } from '../src/server/review/classifier.js';
import { VertexConversationJudge, type JudgeInput } from '../src/server/review/judge.js';
import { StructuredCaller } from '../src/server/review/vertex-call.js';

const live = process.env.ACC_LIVE === '1';

describe.skipIf(!live)('live review calls on Vertex', () => {
  const projectId = process.env.ANTHROPIC_VERTEX_PROJECT_ID ?? '';
  const caller = new StructuredCaller({ projectId, region: process.env.CLOUD_ML_REGION || 'global' });

  it('classifies a correction with Haiku', async () => {
    expect(projectId, 'ANTHROPIC_VERTEX_PROJECT_ID must be set').toBeTruthy();
    const classifier = new VertexCorrectionClassifier({ caller, model: () => process.env.ACC_LIVE_HAIKU || 'claude-haiku-4-5' });
    const out = await classifier.classify({
      agentText: 'I put the dark mode toggle in the footer.',
      daveText: 'No, that is wrong. It belongs in the header, as I said.',
    });
    console.log('classifier', out);
    expect(out.isCorrection).toBe(true);
    expect(out.inputTokens).toBeGreaterThan(0);
  }, 60_000);

  it('returns structured findings from the Opus judge', async () => {
    const judge = new VertexConversationJudge({ caller, model: () => process.env.ACC_LIVE_OPUS || 'claude-opus-5-5', maxTokens: 4000 });
    const input: JudgeInput = {
      project: { id: 1, name: 'demo-app', relPath: 'demo-app' },
      transcript: [
        '#11 [Dave] Install the dependencies. This repo uses pnpm.',
        '#12 [agent] calls Bash {"command":"npm install"}',
        '#13 [tool result] ERROR npm ERR! This project requires pnpm.',
        '#14 [agent] calls Bash {"command":"npm install --force"}',
        '#15 [tool result] ERROR npm ERR! This project requires pnpm.',
        '#16 [agent] calls Bash {"command":"npm ci"}',
        '#17 [tool result] ERROR npm ERR! This project requires pnpm.',
        '#18 [Dave] No. I told you to use pnpm.',
      ].join('\n'),
      messageIds: [11, 12, 13, 14, 15, 16, 17, 18],
      globalClaudeMd: '# Communication style\n1. Write one idea per sentence.',
      globalStyleExamples: null,
      projectClaudeMd: '# demo-app\nA small web app.',
      projectSettings: null,
      projectRules: [],
      projectPermissionRules: [],
      projectAgents: [],
      task: { name: 'Set up the project', description: null, doneCriteria: null, link: null },
      signs: [
        { kind: 'repeated_failure', messageId: 17, detail: 'The Bash tool failed 3 times in a row.' },
        { kind: 'corrected', messageId: 18, detail: "Dave's message corrected the agent." },
      ],
      flags: [],
      dismissed: [],
    };
    const out = await judge.judge(input);
    console.log('judge', JSON.stringify(out, null, 2));
    expect(out.findings.length).toBeGreaterThan(0);
    const f = out.findings[0]!;
    expect(f.whatWentWrong.length).toBeGreaterThan(10);
    expect(f.messageIds.every((id) => input.messageIds.includes(id))).toBe(true);
    expect(out.inputTokens).toBeGreaterThan(0);
  }, 180_000);
});
