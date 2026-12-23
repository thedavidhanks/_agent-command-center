// Went wrong, the judge, proposed changes, and the Review page's numbers
// (spec sections 6.19 and 6.20, items 1 and 3, and Phase 5 in section 8).
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ApplyPreview, ApplyResult, CheckResult, Finding, FindingGroup, ProposedChange } from '../src/shared/review.js';
import { ProposalApplier, normalizeRepo, sourceRepo } from '../src/server/review/proposals.js';
import { projectAgentsForSession } from '../src/server/review/project-agents.js';
import { buildTranscript } from '../src/server/review/transcript.js';
import { loadMessages } from '../src/server/review/messages.js';
import { parseJudgeFindings } from '../src/server/review/judge.js';
import { permissionKind } from '../src/server/review/stats.js';
import { estimateCost } from '../src/server/review/pricing.js';
import { until } from './helpers/fake-sdk.js';
import { insertPrompt, insertTask, messages, reviewFixture, type ReviewFixture } from './helpers/review-fixture.js';

describe('review', () => {
  let r: ReviewFixture;
  let m: ReturnType<typeof messages>;
  let alpha: number;

  beforeEach(async () => {
    r = await reviewFixture();
    m = messages(r.ctx);
    alpha = r.alphaId;
  });
  afterEach(async () => {
    await r.close();
  });

  const conv = (taskId: number | null = null) => r.ctx.sessions.create({ projectId: alpha, taskId }).id;
  const post = async (url: string, payload?: unknown) => r.app.inject({ method: 'POST', url, ...(payload !== undefined ? { payload: payload as object } : {}) });
  const reviewRow = (id: number) => r.ctx.db.prepare('SELECT * FROM review_conversations WHERE conversation_id = ?').get(id) as {
    judge_status: string;
    judge_due_at: string | null;
    judged_at: string | null;
  };

  /** A conversation with one sign that went idle at the fake clock's time. */
  const flaggedIdle = async () => {
    const c = conv();
    m.dave(c, 'Fix the bug.');
    m.agent(c, 'Working on it.');
    m.stop(c);
    await r.ctx.review.check(c, r.clock.now().toISOString());
    return c;
  };

  describe('Went wrong', () => {
    it('creates a finding with source Dave and schedules the judge 30 minutes after idle', async () => {
      const c = conv();
      m.dave(c, 'Rename the module.');
      const reply = m.agent(c, 'I renamed every file in the repo.');
      await r.ctx.review.check(c, r.clock.now().toISOString());
      expect(reviewRow(c).judge_status).toBe('none');

      r.clock.advanceMinutes(5);
      const res = await post(`/api/messages/${reply.id}/went-wrong`, { reason: 'It renamed far too much.' });
      expect(res.statusCode).toBe(201);
      const finding = (res.json() as { finding: Finding }).finding;
      expect(finding).toMatchObject({ source: 'dave', status: 'open', messageId: reply.id, reason: 'It renamed far too much.', conversationId: c });
      expect(finding.evidence[0]!.messageId).toBe(reply.id);
      const due = reviewRow(c).judge_due_at!;
      expect(Date.parse(due) - (r.clock.now().getTime() - 5 * 60_000)).toBe(30 * 60_000);
      expect(finding.judgeDueAt).toBe(due);
      expect(r.events.some((e) => e.type === 'findings.count' && e.data.openFindings === 1)).toBe(true);
      expect((await r.app.inject({ method: 'GET', url: '/api/alerts/counts' })).json()).toMatchObject({ needYou: 0, openFindings: 1 });

      r.judge.next = (input) => [
        {
          whatWentWrong: 'The agent renamed files that the request did not cover.',
          messageIds: [reply.id],
          cause: 'unclear_request',
          signKind: null,
          flagIds: input.flags.map((f) => f.id),
          proposal: { kind: 'project_rule', summary: 'Ask before renaming many files.', text: 'Ask Dave before you rename more than three files.' },
        },
      ];
      r.clock.advanceMinutes(24);
      expect(await r.ctx.review.tick()).toEqual([]);
      r.clock.advanceMinutes(2);
      expect(await r.ctx.review.tick()).toEqual([c]);
      expect(r.judge.inputs).toHaveLength(1);
      expect(r.judge.inputs[0]!.flags).toEqual([{ id: finding.id, messageId: reply.id, reason: 'It renamed far too much.' }]);
      expect(r.ctx.review.store.finding(finding.id)!.status).toBe('answered');
      expect(reviewRow(c).judge_status).toBe('done');

      // A new flag later runs the judge again.
      r.clock.advanceMinutes(5);
      r.ctx.review.flag(reply.id, 'It also skipped the tests.');
      expect(reviewRow(c).judge_status).toBe('due');
      expect(await r.ctx.review.tick()).toEqual([c]);
      expect(r.judge.inputs).toHaveLength(2);
    });

    it('needs a reason and refuses outside sessions', async () => {
      const c = conv();
      const x = m.dave(c, 'Go.');
      expect((await post(`/api/messages/${x.id}/went-wrong`, { reason: '  ' })).statusCode).toBe(400);
      expect((await post(`/api/messages/999999/went-wrong`, { reason: 'x' })).statusCode).toBe(404);
      const outside = Number(
        r.ctx.db.prepare("INSERT INTO conversations (project_id, origin, state, created_at, updated_at) VALUES (?, 'outside', 'idle', 'now', 'now')").run(alpha).lastInsertRowid,
      );
      const o = m.dave(outside, 'hi');
      expect((await post(`/api/messages/${o.id}/went-wrong`, { reason: 'x' })).statusCode).toBe(409);
    });
  });

  describe('the judge', () => {
    it('runs only on flagged conversations, 30 minutes after idle', async () => {
      const quiet = conv();
      m.dave(quiet, 'Add a README.');
      m.agent(quiet, 'Added.');
      await r.ctx.review.check(quiet, r.clock.now().toISOString());
      const flagged = await flaggedIdle();
      expect(reviewRow(quiet).judge_status).toBe('none');
      expect(reviewRow(flagged).judge_status).toBe('due');

      r.clock.advanceMinutes(29);
      await r.ctx.review.tick();
      expect(r.judge.inputs).toHaveLength(0);
      r.clock.advanceMinutes(2);
      await r.ctx.review.tick();
      expect(r.judge.inputs).toHaveLength(1);
      // The judge sees the signs, the files, the rules, and the task inputs.
      const input = r.judge.inputs[0]!;
      expect(input.signs.map((s) => s.kind)).toEqual(['interrupted']);
      expect(input.globalClaudeMd).toContain('Write one idea per sentence.');
      expect(input.projectClaudeMd).toContain('climbing routes');
      expect(input.transcript).toContain('[Dave] Fix the bug.');
      // It runs once. Going idle again with no new flag does not run it again.
      r.clock.advanceMinutes(60);
      await r.ctx.review.check(flagged, r.clock.now().toISOString());
      r.clock.advanceMinutes(60);
      await r.ctx.review.tick();
      expect(r.judge.inputs).toHaveLength(1);
      expect(reviewRow(quiet).judge_status).toBe('none');
    });

    it('stops at the daily limit and records its cost', async () => {
      r.ctx.review.updateSettings({ judgeDailyLimit: 2 });
      const ids = [await flaggedIdle(), await flaggedIdle(), await flaggedIdle()];
      r.clock.advanceMinutes(31);
      const judged = await r.ctx.review.tick();
      expect(judged).toEqual(ids.slice(0, 2));
      expect(reviewRow(ids[2]!).judge_status).toBe('due');
      const status = (await r.app.inject({ method: 'GET', url: '/api/review/judge' })).json().judge as {
        runsToday: number;
        limitReached: boolean;
        costTodayUsd: number;
      };
      expect(status.runsToday).toBe(2);
      expect(status.limitReached).toBe(true);
      // 10,000 input and 1,000 output tokens on Opus 5.5 at $4 and $20 per million.
      expect(status.costTodayUsd).toBeCloseTo(2 * (0.04 + 0.02));
      const usage = r.ctx.db.prepare("SELECT model, input_tokens, cost_usd FROM usage_records WHERE agent_type = 'judge'").all();
      expect(usage).toHaveLength(2);
      expect((await post(`/api/review/conversations/${ids[2]}/judge`)).statusCode).toBe(409);
    });

    it('keeps the due time across a restart', async () => {
      const c = await flaggedIdle();
      await r.reopen();
      r.ctx.review.start();
      r.clock.advanceMinutes(31);
      expect(await r.ctx.review.tick()).toEqual([c]);
      r.ctx.review.stop();
    });

    it('records a failed run and leaves the flag open', async () => {
      const c = conv();
      const x = m.agent(c, 'Done.');
      r.ctx.review.flag(x.id, 'It was not done.');
      r.judge.next = () => {
        throw new Error('Vertex said no.');
      };
      r.clock.advanceMinutes(31);
      await r.ctx.review.tick();
      expect(reviewRow(c).judge_status).toBe('failed');
      expect(r.ctx.review.judgeStatus().lastRun).toMatchObject({ status: 'failed', error: 'Vertex said no.' });
      expect(r.ctx.review.openCount()).toBe(1);
    });

    it('drops message and flag IDs that the conversation does not have', () => {
      const parsed = parseJudgeFindings(
        {
          findings: [
            {
              what_went_wrong: 'It guessed.',
              message_ids: [1, 99],
              cause: 'ignored_rule',
              sign_kind: 'corrected',
              flag_ids: [5, 7],
              proposed_change: { kind: 'project_rule', summary: 'Ask first.', text: 'Ask first.', behavior: null, rule: null, name: null, description: null, tools: null, model: null, replace_text: null },
            },
            { what_went_wrong: 'A one-time slip.', message_ids: [], cause: 'nonsense', sign_kind: null, flag_ids: [], proposed_change: null },
          ],
        },
        new Set([1, 2]),
        new Set([5]),
      );
      expect(parsed[0]).toMatchObject({ messageIds: [1], flagIds: [5], cause: 'ignored_rule', signKind: 'corrected', proposal: { kind: 'project_rule', text: 'Ask first.' } });
      expect(parsed[1]).toMatchObject({ cause: 'missing_instruction', proposal: null });
    });
  });

  /** Creates an open judge finding with a proposal. */
  const judgeFinding = (proposal: ProposedChange | null, signKind: string | null = 'corrected'): Finding =>
    r.ctx.review.store.createFinding(
      { projectId: alpha, conversationId: null, taskId: null, source: 'judge', summary: 'The agent used npm.', evidence: [], cause: 'missing_instruction', signKind: signKind as never, proposal },
      r.clock.now().toISOString(),
    );

  describe('proposed changes', () => {
    it('previews a project rule, applies it after confirm, and the next session receives it', async () => {
      const claudeMd = readFileSync(path.join(r.f.workspace, 'alpha', 'CLAUDE.md'), 'utf8');
      const f = judgeFinding({ kind: 'project_rule', summary: 'Use pnpm.', text: 'Use pnpm, never npm.' });
      const preview = (await post(`/api/review/findings/${f.id}/preview`, {})).json().preview as ApplyPreview;
      expect(preview).toMatchObject({ kind: 'project_rule', acc: true, problems: [] });
      expect(preview.description[0]).toContain('Use pnpm, never npm.');
      expect(preview.after).toBe('1. Use pnpm, never npm.');
      expect((r.ctx.db.prepare('SELECT COUNT(*) AS n FROM project_rules').get() as { n: number }).n).toBe(0);

      const stale = await post(`/api/review/findings/${f.id}/apply`, { planKey: 'wrong' });
      expect(stale.statusCode).toBe(409);
      expect(stale.json().preview.planKey).toBe(preview.planKey);

      const applied = (await post(`/api/review/findings/${f.id}/apply`, { planKey: preview.planKey })).json() as ApplyResult;
      expect(applied.status).toBe('applied');
      expect(applied.finding.status).toBe('applied');
      const rule = r.ctx.db.prepare('SELECT text, source, finding_id FROM project_rules WHERE project_id = ?').get(alpha);
      expect(rule).toEqual({ text: 'Use pnpm, never npm.', source: 'finding', finding_id: f.id });

      // The next ACC session in the project gets the rule in its system prompt.
      const c = r.ctx.sessions.create({ projectId: alpha });
      r.ctx.sessions.send(c.id, 'Install the deps.');
      const q = await r.sdk.next();
      expect((q.options.systemPrompt as { append: string }).append).toContain('1. Use pnpm, never npm.');
      // The project's repo stays unchanged.
      expect(readFileSync(path.join(r.f.workspace, 'alpha', 'CLAUDE.md'), 'utf8')).toBe(claudeMd);

      const changes = (await r.app.inject({ method: 'GET', url: '/api/review/applied' })).json().changes;
      expect(changes[0]).toMatchObject({ targetKind: 'project_rule', signKind: 'corrected', after: '1. Use pnpm, never npm.', effect: { tooFew: true, message: 'too few conversations to tell' } });
      expect((await post(`/api/review/findings/${f.id}/apply`, { planKey: preview.planKey })).statusCode).toBe(409);
    });

    it('lets Dave edit the proposal before he applies it', async () => {
      const f = judgeFinding({ kind: 'project_rule', summary: 'Use pnpm.', text: 'Use pnpm.' });
      const override = { text: 'Use pnpm for every install.' };
      const preview = (await post(`/api/review/findings/${f.id}/preview`, { override })).json().preview as ApplyPreview;
      await post(`/api/review/findings/${f.id}/apply`, { planKey: preview.planKey, override });
      expect(r.ctx.db.prepare('SELECT text FROM project_rules').get()).toEqual({ text: 'Use pnpm for every install.' });
    });

    it('applies a project permission rule, but not one the baseline denies', async () => {
      const ok = judgeFinding({ kind: 'project_permission_rule', summary: 'Allow tests.', behavior: 'allow', rule: 'Bash(npm test:*)' });
      const p = await r.ctx.review.previewApply(ok.id);
      expect(p.warnings.join(' ')).toContain('baseline deny list still applies');
      await r.ctx.review.apply(ok.id, { planKey: p.planKey });
      expect(r.ctx.broker.permissionRules(alpha).allow).toEqual(['Bash(npm test:*)']);

      const bad = judgeFinding({ kind: 'project_permission_rule', summary: 'Allow merge.', behavior: 'allow', rule: 'Bash(gh pr merge:*)' });
      const bp = await r.ctx.review.previewApply(bad.id);
      expect(bp.problems.join(' ')).toContain('baseline deny list blocks');
      await expect(r.ctx.review.apply(bad.id, { planKey: bp.planKey })).rejects.toThrow(/problems/);
    });

    it('stores a project agent that the session manager can pass to the SDK', async () => {
      const f = judgeFinding({
        kind: 'project_agent',
        summary: 'Add a UI checker.',
        name: 'ui-checker',
        description: 'Checks a page for layout problems.',
        text: 'You check web pages.',
        tools: ['Read', 'Bash'],
        model: 'haiku',
      });
      const p = await r.ctx.review.previewApply(f.id);
      await r.ctx.review.apply(f.id, { planKey: p.planKey });
      expect(projectAgentsForSession(r.ctx.db, alpha)).toEqual({
        'ui-checker': { description: 'Checks a page for layout problems.', prompt: 'You check web pages.', tools: ['Read', 'Bash'], model: 'haiku' },
      });
      expect((await r.app.inject({ method: 'GET', url: `/api/projects/${alpha}/settings/agents` })).json().agents).toHaveLength(1);
    });

    it('adds a rule to a permission bundle', async () => {
      const f = judgeFinding({ kind: 'permission_bundle', summary: 'Let read-only agents run tree.', name: 'read-only', behavior: 'allow', rule: 'Bash(tree:*)' });
      const p = await r.ctx.review.previewApply(f.id);
      expect(p.problems).toEqual([]);
      await r.ctx.review.apply(f.id, { planKey: p.planKey });
      expect(r.ctx.catalog.bundles.getByName('read-only')!.allow).toContain('Bash(tree:*)');
    });

    it('returns the exact manual change for the global CLAUDE.md and checks that Dave made it', async () => {
      const file = path.join(r.globalDir, 'CLAUDE.md');
      const before = readFileSync(file, 'utf8');
      const text = '7. Name the file you changed in every summary.';
      const f = judgeFinding({ kind: 'global_claude_md', summary: 'Name changed files.', text });
      const preview = (await post(`/api/review/findings/${f.id}/preview`, {})).json().preview as ApplyPreview;
      expect(preview.acc).toBe(false);
      expect(preview.manualChange).toMatchObject({ file: 'CLAUDE.md', action: 'append', text, hostPath: 'C:\\Users\\dave_\\.claude\\CLAUDE.md' });
      expect(preview.before).toBe(before);
      expect(preview.after).toContain(text);

      const applied = (await post(`/api/review/findings/${f.id}/apply`, { planKey: preview.planKey })).json() as ApplyResult;
      expect(applied.status).toBe('awaiting_check');
      expect(applied.manualChange!.text).toBe(text);
      expect(applied.manualChange!.instructions[0]).toBe('Open C:\\Users\\dave_\\.claude\\CLAUDE.md on the host.');
      // ACC did not write the file.
      expect(readFileSync(file, 'utf8')).toBe(before);
      expect(r.ctx.review.openCount()).toBe(1);

      const notYet = (await post(`/api/review/findings/${f.id}/check`)).json() as CheckResult;
      expect(notYet.done).toBe(false);
      // Dave edits the file by hand, with his own line breaks.
      appendFileSync(file, '\n7. Name the file you changed\nin every summary.\n');
      const done = (await post(`/api/review/findings/${f.id}/check`)).json() as CheckResult;
      expect(done).toMatchObject({ done: true, finding: { status: 'applied' } });
      expect(r.ctx.review.openCount()).toBe(0);
      expect(r.ctx.review.appliedChanges()[0]).toMatchObject({ targetKind: 'global_claude_md', targetRef: 'CLAUDE.md' });
    });

    it('checks a replacement in style-examples.md', async () => {
      const file = path.join(r.globalDir, 'style-examples.md');
      writeFileSync(file, '# Examples\n\nOld rule.\n');
      const f = judgeFinding({ kind: 'global_style_examples', summary: 'Sharpen the rule.', text: 'New rule.', replaceText: 'Old rule.' });
      const p = await r.ctx.review.previewApply(f.id);
      expect(p.manualChange).toMatchObject({ action: 'replace', find: 'Old rule.', text: 'New rule.' });
      await r.ctx.review.apply(f.id, { planKey: p.planKey });
      writeFileSync(file, '# Examples\n\nOld rule.\nNew rule.\n');
      expect(r.ctx.review.checkManual(f.id).done).toBe(false);
      writeFileSync(file, '# Examples\n\nNew rule.\n');
      expect(r.ctx.review.checkManual(f.id).done).toBe(true);
    });

    it('offers a task in the plugin source repo when it is a workspace project', async () => {
      const t = new Date().toISOString();
      r.ctx.db
        .prepare(
          `INSERT INTO catalog_items (kind, key, name, plugin_key, marketplace, details_json, first_seen_at, last_seen_at, updated_at)
           VALUES ('plugin', 'github-workflow@github-workflows', 'github-workflow', NULL, 'github-workflows', ?, ?, ?, ?)`,
        )
        .run(JSON.stringify({ marketplaceSource: { source: 'github', repo: 'thedavidhanks/github-workflows' } }), t, t, t);
      r.ctx.db
        .prepare(
          `INSERT INTO catalog_items (kind, key, name, plugin_key, marketplace, first_seen_at, last_seen_at, updated_at)
           VALUES ('skill', 'github-workflow@github-workflows/skill/next-issue', 'next-issue', 'github-workflow@github-workflows', 'github-workflows', ?, ?, ?)`,
        )
        .run(t, t, t);
      r.ctx.db.prepare("UPDATE projects SET git_remote = 'git@github.com:thedavidhanks/github-workflows.git' WHERE rel_path = 'claude-convos'").run();
      const target = r.ctx.store.getByRelPath('claude-convos')!;
      const created: { projectId: number; input: unknown }[] = [];
      const applier = new ProposalApplier({
        db: r.ctx.db,
        catalog: r.ctx.catalog,
        tasks: {
          preview: async () => ({ planKey: 'task-key', problems: [] }),
          create: async (projectId, input) => {
            created.push({ projectId, input });
            return { id: 77 };
          },
        },
        globalFiles: { claudeMd: '/nope', styleExamples: '/nope', hostHome: null },
      });
      const f = { id: 1, projectId: alpha, summary: 'The skill picked a closed issue.', proposal: { kind: 'plugin_skill', summary: 'Skip closed issues.', name: 'next-issue', text: 'Filter out closed issues.' } as ProposedChange };
      const preview = await applier.preview(f);
      expect(preview.problems).toEqual([]);
      expect(preview.taskOffer).toMatchObject({ pluginKey: 'github-workflow@github-workflows', projectId: target.id, taskPreview: { planKey: 'task-key' } });
      expect(preview.taskOffer!.task.description).toContain('The skill picked a closed issue.');
      const { outcome } = await applier.apply(f, preview.planKey, t);
      expect(outcome.taskId).toBe(77);
      expect(created[0]).toMatchObject({ projectId: target.id, input: { planKey: 'task-key' } });

      // No matching project means no offer.
      r.ctx.db.prepare("UPDATE projects SET git_remote = NULL WHERE rel_path = 'claude-convos'").run();
      expect((await applier.preview(f)).problems[0]).toContain('not a project in the workspace');
    });

    it('matches repo URLs in their common forms', () => {
      const want = 'github.com/thedavidhanks/github-workflows';
      expect(sourceRepo({ source: 'github', repo: 'thedavidhanks/github-workflows' })).toBe(want);
      expect(normalizeRepo('https://github.com/thedavidhanks/github-workflows.git')).toBe(want);
      expect(normalizeRepo('git@github.com:thedavidhanks/github-workflows.git')).toBe(want);
      expect(normalizeRepo('ssh://git@github.com:22/thedavidhanks/github-workflows')).toBe(want);
      expect(sourceRepo({ source: 'git', url: 'https://bitbucket.org/ricews/rice-tss-aica-configs.git' })).toBe('bitbucket.org/ricews/rice-tss-aica-configs');
    });

    it('dismisses with a reason, keeps Later open, and gives dismissed findings to the judge', async () => {
      const a = judgeFinding({ kind: 'project_rule', summary: 'x', text: 'Always use tabs.' });
      const b = judgeFinding(null);
      const later = (await post(`/api/review/findings/${b.id}/later`)).json().finding as Finding;
      expect(later.status).toBe('open');
      expect(later.laterAt).not.toBeNull();
      expect((await post(`/api/review/findings/${a.id}/dismiss`, { reason: 'Tabs are wrong here.' })).json().finding).toMatchObject({ status: 'dismissed', dismissReason: 'Tabs are wrong here.' });
      expect(r.ctx.review.openCount()).toBe(1);
      const groups = (await r.app.inject({ method: 'GET', url: '/api/review/findings' })).json().groups as FindingGroup[];
      expect(groups).toHaveLength(1);
      expect(groups[0]!.findings.map((f) => f.id)).toEqual([b.id]);

      const c = await flaggedIdle();
      r.clock.advanceMinutes(31);
      await r.ctx.review.tick();
      expect(r.judge.inputs.at(-1)!.dismissed).toEqual([{ summary: 'The agent used npm.', reason: 'Tabs are wrong here.', proposal: 'x' }]);
      expect(c).toBeGreaterThan(0);
    });
  });

  describe('did it help', () => {
    const measured = (createdAt: string, signs: number) => {
      const c = conv();
      r.ctx.db.prepare('UPDATE conversations SET created_at = ? WHERE id = ?').run(createdAt, c);
      r.ctx.db.prepare('INSERT INTO review_conversations (conversation_id, project_id, signs_checked_at, updated_at) VALUES (?, ?, ?, ?)').run(c, alpha, createdAt, createdAt);
      for (let i = 0; i < signs; i++) {
        r.ctx.db
          .prepare("INSERT INTO warning_signs (conversation_id, project_id, kind, dedupe_key, detail, created_at, updated_at) VALUES (?, ?, 'corrected', ?, 'x', ?, ?)")
          .run(c, alpha, `corrected:${i}`, createdAt, createdAt);
      }
    };
    const at = (day: number) => new Date(Date.UTC(2026, 11, day, 12)).toISOString();

    it('compares the sign rate before and after, or says there are too few', async () => {
      const f = judgeFinding({ kind: 'project_rule', summary: 'x', text: 'Read the README first.' });
      for (let i = 0; i < 12; i++) measured(at(1) .replace('12:', `${String(i).padStart(2, '0')}:`), i < 6 ? 2 : 0);
      for (let i = 0; i < 5; i++) measured(at(20).replace('12:', `${String(i).padStart(2, '0')}:`), i < 1 ? 1 : 0);
      const p = await r.ctx.review.previewApply(f.id);
      await r.ctx.review.apply(f.id, { planKey: p.planKey });
      r.ctx.db.prepare('UPDATE applied_changes SET applied_at = ?').run(at(10));
      let effect = r.ctx.review.appliedChanges()[0]!.effect;
      expect(effect).toMatchObject({ tooFew: true, message: 'too few conversations to tell', before: { conversations: 12, signs: 12 }, after: { conversations: 5, signs: 1 } });
      for (let i = 5; i < 12; i++) measured(at(20).replace('12:', `${String(i).padStart(2, '0')}:`), 0);
      effect = r.ctx.review.appliedChanges()[0]!.effect;
      expect(effect.tooFew).toBe(false);
      expect(effect.before.rate).toBeCloseTo(1);
      expect(effect.after.rate).toBeCloseTo(1 / 12);
      expect(effect.message).toBe('The "corrected" sign came 1.00 times per conversation before the change and 0.08 times after it.');
    });

    it('uses at most 20 conversations on each side', async () => {
      const f = judgeFinding({ kind: 'project_rule', summary: 'x', text: 'Be brief.' });
      for (let i = 0; i < 25; i++) measured(new Date(Date.UTC(2026, 10, 1 + i)).toISOString(), i < 5 ? 1 : 0);
      for (let i = 0; i < 25; i++) measured(new Date(Date.UTC(2026, 11, 1 + i)).toISOString(), 0);
      const p = await r.ctx.review.previewApply(f.id);
      await r.ctx.review.apply(f.id, { planKey: p.planKey });
      r.ctx.db.prepare('UPDATE applied_changes SET applied_at = ?').run(new Date(Date.UTC(2026, 10, 28)).toISOString());
      const effect = r.ctx.review.appliedChanges()[0]!.effect;
      // The five early signs fall outside the last 20 conversations before the change.
      expect(effect.before).toEqual({ conversations: 20, signs: 0, rate: 0 });
      expect(effect.after.conversations).toBe(20);
    });
  });

  describe('always allow', () => {
    const approve = (command: string, decision = 'allow_once') =>
      insertPrompt(r.ctx, { conversationId: null, projectId: alpha, input: { command }, status: 'allowed', answer: { decision } });

    it('proposes an always-allow rule after five approvals of the same kind in one project', async () => {
      for (let i = 0; i < 4; i++) approve(`npm test -- --grep case${i}`);
      approve('npm test', 'allow_always');
      expect(r.ctx.review.refreshAlwaysAllow(alpha)).toEqual([]);
      const fifth = approve('npm test -- --watch=false');
      r.ctx.bus.publish('prompt.answered', { promptId: fifth, outcome: 'allowed' });
      const open = r.ctx.review.store.listFindings({ source: 'always_allow' });
      expect(open).toHaveLength(1);
      expect(open[0]!.proposal).toMatchObject({ kind: 'project_permission_rule', behavior: 'allow', rule: 'Bash(npm test:*)' });
      expect(open[0]!.summary).toContain('5 times');
      // A sixth approval does not propose it twice.
      approve('npm test -- x');
      expect(r.ctx.review.refreshAlwaysAllow(alpha)).toEqual([]);

      const p = await r.ctx.review.previewApply(open[0]!.id);
      await r.ctx.review.apply(open[0]!.id, { planKey: p.planKey });
      expect(r.ctx.db.prepare('SELECT behavior, rule, source FROM project_permission_rules WHERE project_id = ?').all(alpha)).toEqual([
        { behavior: 'allow', rule: 'Bash(npm test:*)', source: 'finding' },
      ]);
    });

    it('never proposes a kind that the baseline denies', () => {
      for (let i = 0; i < 6; i++) approve(`gh pr merge ${i}`);
      expect(r.ctx.review.refreshAlwaysAllow(alpha)).toEqual([]);
    });

    it('defines the kind by suggestion, command prefix, domain, or tool', () => {
      expect(permissionKind('Bash', { command: 'git status -s' }, [])).toEqual({ key: 'Bash(git status:*)', rule: 'Bash(git status:*)' });
      expect(permissionKind('Bash', { command: 'ls -la' }, [])!.rule).toBe('Bash(ls:*)');
      expect(permissionKind('Bash', { command: 'gh pr view 3' }, [])!.rule).toBe('Bash(gh pr view:*)');
      expect(permissionKind('Bash', { command: 'npm test -- --grep x' }, [])!.rule).toBe('Bash(npm test:*)');
      expect(permissionKind('Bash', { command: 'FOO=1 make' }, [])).toBeNull();
      expect(permissionKind('Bash', { command: 'npm run build' }, [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: 'npm run build:*' }] }])!.rule).toBe(
        'Bash(npm run build:*)',
      );
      expect(permissionKind('WebFetch', { url: 'https://docs.example.com/a' }, [])!.rule).toBe('WebFetch(domain:docs.example.com)');
      expect(permissionKind('mcp__github__get_issue', {}, [])!.rule).toBe('mcp__github__get_issue');
    });
  });

  it('counts interactions per finished task, per project and over time', async () => {
    const task = insertTask(r.ctx, alpha, { status: 'done', doneAt: r.clock.now().toISOString() });
    const c = conv(task);
    m.dave(c, 'Fix it.');
    m.agent(c, 'Fixed.');
    m.vscodeDave(c, 'Also add a test.');
    insertPrompt(r.ctx, { conversationId: c, projectId: alpha, status: 'allowed', answer: { decision: 'allow_once' } });
    insertPrompt(r.ctx, { conversationId: c, projectId: alpha, status: 'cancelled' });
    insertTask(r.ctx, alpha);
    const report = (await r.app.inject({ method: 'GET', url: '/api/review/interactions?weeks=4' })).json().report;
    expect(report.overall).toEqual({ tasks: 1, interactions: 3, perTask: 3 });
    expect(report.projects[0]).toMatchObject({ projectId: alpha, tasks: 1, perTask: 3 });
    expect(report.weekly).toHaveLength(4);
    expect(report.weekly.at(-1)).toMatchObject({ tasks: 1, interactions: 3 });
  });

  it('cuts large tool outputs in the transcript and keeps flagged messages', () => {
    const c = conv();
    m.dave(c, 'Run the tests.');
    m.toolUse(c, 't1', 'Bash', { command: 'npm test' });
    m.toolResult(c, 't1', `START${'x'.repeat(50_000)}END`);
    const flagged = m.agent(c, 'All tests pass.');
    const t = buildTranscript(loadMessages(r.ctx.db, c), { keep: new Set([flagged.id]) });
    expect(t.text.length).toBeLessThan(3000);
    expect(t.text).toContain('START');
    expect(t.text).toContain('END');
    expect(t.text).toContain('characters cut');
    expect(t.text).toContain(`#${flagged.id} [agent] All tests pass.`);
    const tight = buildTranscript(loadMessages(r.ctx.db, c), { maxChars: 200, keep: new Set([flagged.id]) });
    expect(tight.messageIds).toContain(flagged.id);
  });

  it('prices tokens by model', () => {
    expect(estimateCost('claude-opus-5-5', { inputTokens: 1_000_000, outputTokens: 0 })).toBeCloseTo(4);
    expect(estimateCost('claude-haiku-4-5', { inputTokens: 0, outputTokens: 1_000_000 })).toBeCloseTo(5);
    expect(estimateCost('mystery-model', { inputTokens: 1, outputTokens: 1 })).toBeNull();
  });

  it('serves review settings', async () => {
    expect((await r.app.inject({ method: 'GET', url: '/api/settings/review' })).json().settings).toEqual({ judgeDailyLimit: 20, judgeDelayMinutes: 30, enabled: true });
    const res = await r.app.inject({ method: 'PUT', url: '/api/settings/review', payload: { judgeDailyLimit: 5 } });
    expect(res.json().settings.judgeDailyLimit).toBe(5);
    expect((await r.app.inject({ method: 'PUT', url: '/api/settings/review', payload: { judgeDailyLimit: -1 } })).statusCode).toBe(400);
  });

  it('checks the signs when a real conversation goes idle', async () => {
    const c = r.ctx.sessions.create({ projectId: alpha });
    r.ctx.sessions.send(c.id, 'hello');
    const q = await r.sdk.next();
    q.emit({ type: 'system', subtype: 'init', session_id: 's', uuid: crypto.randomUUID() });
    q.emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, duration_ms: 10, total_cost_usd: 0.001, modelUsage: {}, session_id: 's', uuid: crypto.randomUUID() });
    await until(() => r.events.some((e) => e.type === 'review.signs'));
    await r.ctx.review.settled();
    expect(r.ctx.db.prepare('SELECT signs_checked_at FROM review_conversations WHERE conversation_id = ?').get(c.id)).toMatchObject({ signs_checked_at: expect.any(String) });
  });
});
