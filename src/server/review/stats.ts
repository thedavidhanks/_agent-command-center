// Numbers for the Review page (spec section 6.19, items 19 to 21, and section
// 6.20, items 1 and 3).
import type { Db } from '../db/index.js';
import type { ChangeEffect, InteractionsPoint, InteractionsReport, SignKind } from '../../shared/review.js';
import { formatRule, parseRule } from '../prompts/broker.js';
import { checkBaseline } from '../prompts/baseline.js';
import { daveMessages, loadMessages } from './messages.js';

// ---------------------------------------------------------------------------
// Did the change help? (spec section 6.19, items 19 to 21)

export const EFFECT_RULES = { window: 20, minimum: 10 };

/**
 * Compares the rate of one sign in a project before and after a change. The
 * rate is signs per conversation. Each side uses up to 20 measured
 * conversations: the last 20 that started before the change, and the first 20
 * that started after it. A conversation counts once ACC checked its signs.
 */
export function changeEffect(db: Db, projectId: number | null, signKind: SignKind | null, appliedAt: string): ChangeEffect {
  const empty = { conversations: 0, signs: 0, rate: null };
  if (projectId === null || signKind === null) {
    return { signKind, before: empty, after: empty, tooFew: true, message: 'This change names no warning sign, so ACC has nothing to compare.' };
  }
  const side = (sql: string) => {
    const ids = (db.prepare(sql).all(projectId, appliedAt, EFFECT_RULES.window) as { id: number }[]).map((r) => r.id);
    if (!ids.length) return { conversations: 0, signs: 0, rate: null };
    const n = (
      db
        .prepare(`SELECT COUNT(*) AS n FROM warning_signs WHERE kind = ? AND conversation_id IN (${ids.map(() => '?').join(', ')})`)
        .get(signKind, ...ids) as { n: number }
    ).n;
    return { conversations: ids.length, signs: n, rate: n / ids.length };
  };
  const base = `SELECT c.id FROM conversations c JOIN review_conversations rc ON rc.conversation_id = c.id
                WHERE c.project_id = ? AND rc.signs_checked_at IS NOT NULL`;
  const before = side(`${base} AND c.created_at < ? ORDER BY c.created_at DESC, c.id DESC LIMIT ?`);
  const after = side(`${base} AND c.created_at >= ? ORDER BY c.created_at ASC, c.id ASC LIMIT ?`);
  const tooFew = before.conversations < EFFECT_RULES.minimum || after.conversations < EFFECT_RULES.minimum;
  const fmt = (r: number | null) => (r === null ? 'none' : r.toFixed(2));
  return {
    signKind,
    before,
    after,
    tooFew,
    message: tooFew
      ? 'too few conversations to tell'
      : `The "${signKind}" sign came ${fmt(before.rate)} times per conversation before the change and ${fmt(after.rate)} times after it.`,
  };
}

// ---------------------------------------------------------------------------
// Interactions per finished task (spec section 6.20, item 1)

/**
 * An interaction is a message that Dave sends or a prompt that he answers. A
 * cancelled prompt is not an answer. A finished task is one marked done. Its
 * week is the week of its done time, starting on Monday in UTC.
 */
export function interactionsReport(db: Db, opts: { projectId?: number; weeks?: number; now: Date }): InteractionsReport {
  const weeks = Math.min(Math.max(opts.weeks ?? 12, 1), 104);
  const tasks = db
    .prepare(
      `SELECT t.id, t.project_id, t.done_at, p.name AS project_name FROM tasks t JOIN projects p ON p.id = t.project_id
       WHERE t.status = 'done' AND t.done_at IS NOT NULL ${opts.projectId !== undefined ? 'AND t.project_id = ?' : ''}
       ORDER BY t.done_at`,
    )
    .all(...(opts.projectId !== undefined ? [opts.projectId] : [])) as { id: number; project_id: number; done_at: string; project_name: string }[];

  const counted = tasks.map((t) => ({ ...t, interactions: taskInteractions(db, t.id) }));
  const firstWeek = weekStart(new Date(opts.now.getTime() - (weeks - 1) * 7 * 86_400_000));
  const series = (rows: typeof counted): InteractionsPoint[] => {
    const points: InteractionsPoint[] = [];
    for (let i = 0; i < weeks; i++) {
      const start = new Date(Date.parse(firstWeek) + i * 7 * 86_400_000).toISOString().slice(0, 10);
      const inWeek = rows.filter((r) => weekStart(new Date(r.done_at)) === start);
      const n = inWeek.reduce((s, r) => s + r.interactions, 0);
      points.push({ weekStart: start, tasks: inWeek.length, interactions: n, perTask: inWeek.length ? n / inWeek.length : null });
    }
    return points;
  };
  const sum = (rows: typeof counted) => {
    const n = rows.reduce((s, r) => s + r.interactions, 0);
    return { tasks: rows.length, interactions: n, perTask: rows.length ? n / rows.length : null };
  };
  const byProject = new Map<number, typeof counted>();
  for (const t of counted) byProject.set(t.project_id, [...(byProject.get(t.project_id) ?? []), t]);
  return {
    overall: sum(counted),
    projects: [...byProject.entries()]
      .map(([projectId, rows]) => ({ projectId, projectName: rows[0]!.project_name, ...sum(rows), weekly: series(rows) }))
      .sort((a, b) => a.projectName.localeCompare(b.projectName)),
    weekly: series(counted),
  };
}

export function taskInteractions(db: Db, taskId: number): number {
  const convs = (db.prepare('SELECT id FROM conversations WHERE task_id = ?').all(taskId) as { id: number }[]).map((r) => r.id);
  let n = 0;
  for (const id of convs) n += daveMessages(loadMessages(db, id)).length;
  const p = db
    .prepare(
      `SELECT COUNT(*) AS n FROM prompts pr JOIN conversations c ON c.id = pr.conversation_id
       WHERE c.task_id = ? AND pr.status IN ('allowed', 'denied', 'answered')`,
    )
    .get(taskId) as { n: number };
  return n + p.n;
}

function weekStart(d: Date): string {
  const day = (d.getUTCDay() + 6) % 7;
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
  return monday.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// "Always allow" proposals (spec section 6.20, item 3)

export const ALWAYS_ALLOW_THRESHOLD = 5;

export interface PermissionKind {
  /** The key that groups approvals of the same kind. */
  key: string;
  /** The rule that "always allow" would add. */
  rule: string;
}

/**
 * Decides the kind of a permission prompt. Approvals of the same kind count
 * toward one "always allow" proposal.
 *
 * 1. When Claude Code suggested an allow rule, the kind is that rule, such as
 *    "Bash(npm test:*)".
 * 2. Else, for Bash, the kind is the command prefix (see commandPrefix).
 *    "git status -s" gives "Bash(git status:*)", and "gh pr view 3" gives
 *    "Bash(gh pr view:*)".
 * 3. Else, for WebFetch, the kind is the URL's host, as "WebFetch(domain:host)".
 * 4. Else the kind is the tool alone.
 */
export function permissionKind(toolName: string, input: Record<string, unknown>, suggestions: unknown[]): PermissionKind | null {
  for (const s of suggestions as { type?: string; behavior?: string; rules?: { toolName: string; ruleContent?: string }[] }[]) {
    if (s?.type === 'addRules' && s.behavior === 'allow' && Array.isArray(s.rules) && s.rules.length) {
      const rule = s.rules.map((r) => formatRule({ toolName: r.toolName, ...(r.ruleContent !== undefined ? { ruleContent: r.ruleContent } : {}) })).join(' ');
      if (s.rules.length === 1) return { key: rule, rule };
    }
  }
  if (toolName === 'Bash' && typeof input.command === 'string') {
    const prefix = commandPrefix(input.command);
    return prefix ? { key: `Bash(${prefix}:*)`, rule: `Bash(${prefix}:*)` } : null;
  }
  if (toolName === 'WebFetch' && typeof input.url === 'string') {
    try {
      const host = new URL(input.url).hostname;
      return { key: `WebFetch(domain:${host})`, rule: `WebFetch(domain:${host})` };
    } catch {
      return null;
    }
  }
  return { key: toolName, rule: toolName };
}

/** Programs whose subcommands have their own subcommands, such as "gh pr view". */
const NESTED_CLIS = new Set(['gh', 'gcloud', 'aws', 'az', 'sf', 'sfdx', 'kubectl', 'docker', 'npm', 'pnpm', 'yarn', 'git']);

/**
 * The command prefix of a shell command: the program and the words after it
 * that look like subcommands. Most programs keep one subcommand word. Programs
 * in NESTED_CLIS keep two, so "gh pr view 3" gives "gh pr view" and never the
 * broader "gh pr". A command that starts with a shell operator has no prefix.
 */
export function commandPrefix(command: string): string | null {
  const words = command.trim().split(/\s+/);
  const first = words[0];
  if (!first || /[|;&<>$`(){}=]/.test(first)) return null;
  const max = NESTED_CLIS.has(first) ? 2 : 1;
  const out = [first];
  for (const w of words.slice(1, 1 + max)) {
    if (!/^[a-z][\w.-]*$/i.test(w)) break;
    out.push(w);
  }
  return out.join(' ');
}

export interface AlwaysAllowCandidate {
  projectId: number;
  rule: string;
  approvals: number;
  promptIds: number[];
}

/**
 * Finds kinds of permission that Dave approved once at least five times in a
 * project. A kind that a project permission rule already allows, or that the
 * baseline deny list blocks, is left out.
 */
export function alwaysAllowCandidates(db: Db, projectId?: number): AlwaysAllowCandidate[] {
  const rows = db
    .prepare(
      `SELECT id, project_id, tool_name, input_json, suggestions_json, answer_json FROM prompts
       WHERE kind = 'permission' AND status = 'allowed' AND project_id IS NOT NULL ${projectId !== undefined ? 'AND project_id = ?' : ''}
       ORDER BY id`,
    )
    .all(...(projectId !== undefined ? [projectId] : [])) as {
    id: number;
    project_id: number;
    tool_name: string | null;
    input_json: string;
    suggestions_json: string | null;
    answer_json: string | null;
  }[];
  const groups = new Map<string, AlwaysAllowCandidate>();
  for (const r of rows) {
    const answer = safe(r.answer_json) as { decision?: string } | null;
    if (answer?.decision === 'allow_always') continue;
    const kind = permissionKind(r.tool_name ?? 'unknown', (safe(r.input_json) as Record<string, unknown>) ?? {}, (safe(r.suggestions_json) as unknown[]) ?? []);
    if (!kind) continue;
    const id = `${r.project_id}\u0000${kind.key}`;
    const g = groups.get(id) ?? { projectId: r.project_id, rule: kind.rule, approvals: 0, promptIds: [] };
    g.approvals++;
    g.promptIds.push(r.id);
    groups.set(id, g);
  }
  const allowed = db.prepare("SELECT 1 FROM project_permission_rules WHERE project_id = ? AND behavior = 'allow' AND rule = ?");
  return [...groups.values()].filter((g) => {
    if (g.approvals < ALWAYS_ALLOW_THRESHOLD) return false;
    if (allowed.get(g.projectId, g.rule)) return false;
    const parsed = parseRule(g.rule);
    if (parsed.toolName === 'Bash' && parsed.ruleContent) {
      const command = parsed.ruleContent.replace(/:\*$/, '');
      const decision = checkBaseline(command, { currentBranch: null, upstream: null, baseBranch: null, defaultBranch: null, productionTargets: [] });
      if (!decision.allowed) return false;
    }
    return true;
  });
}

function safe(json: string | null): unknown {
  if (!json) return null;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return null;
  }
}
