// Helpers for the Playwright tests. They seed data through the API and the
// launcher's test-only /__e2e/ routes (see server.mjs).
import AxeBuilder from '@axe-core/playwright';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AccountFillPreview, AccountInput, AccountView } from '../../src/shared/account-model.js';

export interface ProjectLite {
  id: number;
  relPath: string;
  name: string;
}

export async function projects(request: APIRequestContext): Promise<ProjectLite[]> {
  const r = await request.get('/api/projects');
  expect(r.ok()).toBeTruthy();
  return ((await r.json()) as { projects: ProjectLite[] }).projects;
}

export async function projectId(request: APIRequestContext, relPath: string): Promise<number> {
  const p = (await projects(request)).find((x) => x.relPath === relPath);
  if (!p) throw new Error(`No fixture project ${relPath}`);
  return p.id;
}

export async function accounts(request: APIRequestContext): Promise<AccountView[]> {
  const r = await request.get('/api/accounts');
  expect(r.ok(), await r.text()).toBeTruthy();
  return ((await r.json()) as { accounts: AccountView[] }).accounts;
}

/** Finds the account by its label or its GitHub login, or adds it (Phase 8 spec section 5). The specs share one server, so another spec may have added it. */
export async function ensureAccount(request: APIRequestContext, input: AccountInput): Promise<AccountView> {
  const found = (await accounts(request)).find(
    (a) => a.kind === input.kind && ((input.kind === 'github' && a.identifier === input.login) || (!!input.label && a.label === input.label)),
  );
  if (found) return found;
  const r = await request.post('/api/accounts', { data: input });
  expect(r.status(), await r.text()).toBe(201);
  return ((await r.json()) as { account: AccountView }).account;
}

const githubInput = (login: string): AccountInput => ({ kind: 'github', login, commitName: 'Test Person', commitEmail: `${login}@example.invalid` });
/** The two GitHub accounts whose logins the launcher's fakes know. */
export const homeAccount = (request: APIRequestContext) => ensureAccount(request, githubInput('octo-home'));
export const officeAccount = (request: APIRequestContext) => ensureAccount(request, githubInput('octo-office'));
/** The Bitbucket account whose token the launcher's fake accepts. */
export const bitbucketAccount = (request: APIRequestContext) =>
  ensureAccount(request, {
    kind: 'bitbucket',
    label: 'Team repos',
    email: 'builder@example.invalid',
    token: 'bb-e2e-good-token',
    workspace: 'example-team',
    commitName: 'Test Person',
    commitEmail: 'builder@example.invalid',
  });
export const asanaAccount = (request: APIRequestContext) =>
  ensureAccount(request, { kind: 'asana', label: 'Office tasks', token: 'asana-test-work-token', workspaceGid: '1001' });

/** The Docker volume that holds one account's login. */
export async function loginVolume(request: APIRequestContext, id: string): Promise<string> {
  const r = await request.get(`/api/accounts/${id}/fill`);
  expect(r.ok(), await r.text()).toBeTruthy();
  return ((await r.json()) as AccountFillPreview).volume;
}

/** Removes the account with this label, if there is one. */
export async function removeAccount(request: APIRequestContext, label: string): Promise<void> {
  const a = (await accounts(request)).find((x) => x.label === label);
  if (!a) return;
  const { planKey } = (await (await request.get(`/api/accounts/${a.id}/removal`)).json()) as { planKey: string };
  const r = await request.delete(`/api/accounts/${a.id}`, { data: { planKey } });
  expect(r.ok(), await r.text()).toBeTruthy();
}

export async function setAccounts(request: APIRequestContext, pid: number, patch: { vcAccountId?: string | null; asanaAccountId?: string | null }): Promise<void> {
  const r = await request.put(`/api/projects/${pid}/accounts`, { data: patch });
  expect(r.ok(), await r.text()).toBeTruthy();
}

/** Resolves every open alert, so a test starts with an empty "needs you" list. */
export async function clearAlerts(request: APIRequestContext): Promise<void> {
  const r = await request.get('/api/alerts');
  const list = (await r.json()) as { needYou: { id: number }[]; later: { id: number }[]; review: { id: number }[] };
  for (const a of [...list.needYou, ...list.later, ...list.review]) {
    await request.post(`/api/alerts/${a.id}/resolve?force=1`);
  }
}

export async function seedAlert(
  request: APIRequestContext,
  body: { kind: string; title: string; body?: string; projectId?: number; fixCommand?: string; runtimeId?: string; dedupeKey?: string; meta?: Record<string, unknown> },
): Promise<number> {
  const r = await request.post('/__e2e/alerts', { data: body });
  expect(r.ok()).toBeTruthy();
  return ((await r.json()) as { alert: { id: number } }).alert.id;
}

export async function seedPrompt(
  request: APIRequestContext,
  body: {
    projectId: number;
    kind: 'permission' | 'question';
    toolName?: string;
    input: unknown;
    suggestions?: unknown[];
    /** Ignored. The broker writes the alert's summary itself. Kept so the seeds read clearly. */
    summary?: string;
    taskId?: number;
    conversationId?: number;
    /** The fake agent starts a helper before it asks. */
    helpersActive?: boolean;
    /** The message that Dave appears to send. It triggers the fake agent's question. */
    message?: string;
  },
): Promise<{ promptId: number; conversationId: number }> {
  const r = await request.post('/__e2e/prompt', { data: body });
  expect(r.ok()).toBeTruthy();
  return (await r.json()) as { promptId: number; conversationId: number };
}

let taskSeq = 0;

/** Starts a task through the preview and create API, like the start button does. */
export async function startTask(
  request: APIRequestContext,
  projectIdValue: number,
  name: string,
  extra: Record<string, unknown> = {},
): Promise<{ id: number; worktreeRelPath: string | null; branch: string | null }> {
  const form = { name: `${name} ${++taskSeq}-${Date.now() % 100000}`, mode: 'worktree', ...extra };
  const pr = await request.post(`/api/projects/${projectIdValue}/tasks/preview`, { data: form });
  expect(pr.ok(), await pr.text()).toBeTruthy();
  const { preview } = (await pr.json()) as { preview: { planKey: string; problems: string[] } };
  expect(preview.problems).toEqual([]);
  const cr = await request.post(`/api/projects/${projectIdValue}/tasks`, { data: { ...form, planKey: preview.planKey } });
  expect(cr.ok(), await cr.text()).toBeTruthy();
  return ((await cr.json()) as { task: { id: number; worktreeRelPath: string | null; branch: string | null } }).task;
}

/** The fixture workspace of the server on a port. server.mjs builds it there. */
export function fixtureWorkspace(port: number): string {
  return path.join(os.tmpdir(), `acc-e2e-${port}`, 'workspace');
}

export function portOf(baseURL: string | undefined): number {
  return Number(new URL(baseURL ?? 'http://127.0.0.1:4398').port);
}

/** Writes files inside the fixture workspace and optionally commits them in a folder. */
export function writeFixture(port: number, dir: string, files: Record<string, string>, commitMessage?: string): void {
  const root = path.join(fixtureWorkspace(port), dir);
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(root, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  if (commitMessage) {
    const env = {
      ...process.env,
      GIT_CONFIG_GLOBAL: path.join(os.tmpdir(), `acc-e2e-${port}`, '.gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      HOME: path.join(os.tmpdir(), `acc-e2e-${port}`),
    };
    execFileSync('git', ['add', '-A'], { cwd: root, env });
    execFileSync('git', ['commit', '-q', '-m', commitMessage], { cwd: root, env });
  }
}

/** Runs axe and fails on serious or critical WCAG 2.2 AA violations. */
export async function expectAccessible(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  const bad = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  const summary = bad.map((v) => `${v.id} (${v.impact}): ${v.help}\n  ${v.nodes.map((n) => n.target.join(' ')).slice(0, 5).join('\n  ')}`).join('\n');
  expect(bad, `${label} has accessibility violations:\n${summary}`).toEqual([]);
}
