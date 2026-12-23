// Applying a proposed change (spec section 6.19, items 13 to 17, and
// anti-goal 2). Apply always has two steps:
//   1. The preview says in full sentences what will change. It writes nothing.
//   2. The confirm call carries the preview's plan key. ACC plans again from
//      the current state and answers 409 with the new preview when anything
//      changed in between.
//
// Database targets change at once after the confirm. Dave's global files are
// mounted read-only, so ACC returns the exact change for Dave to make by hand
// and checks it later. A plugin's skills are installed copies, so ACC offers a
// task in the plugin's source repo when that repo is a workspace project.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Db } from '../db/index.js';
import type { CatalogService } from '../catalog/service.js';
import { validateRule } from '../catalog/rules.js';
import { checkBaseline } from '../prompts/baseline.js';
import { ConflictError, InvalidInputError, NotFoundError } from '../git/errors.js';
import type { ApplyPreview, ManualChange, PluginTaskOffer, ProposedChange } from '../../shared/review.js';
import { AGENT_NAME, getProjectAgent, upsertProjectAgent } from './project-agents.js';

/** The parts of M5's task service that a plugin task offer needs. */
export interface TaskOfferPort {
  preview(projectId: number, input: { name: string; description?: string | null }): Promise<{ planKey: string; problems: string[] }>;
  create(projectId: number, input: { name: string; description?: string | null; planKey: string }): Promise<{ id: number }>;
}

export interface GlobalFiles {
  /** Where ACC reads Dave's global CLAUDE.md, read-only. */
  claudeMd: string;
  /** Where ACC reads Dave's style-examples.md, read-only. */
  styleExamples: string;
  /** The host's home folder, for the path that Dave edits. */
  hostHome: string | null;
}

export interface ProposalDeps {
  db: Db;
  catalog: CatalogService | null;
  tasks: TaskOfferPort | null;
  globalFiles: GlobalFiles;
}

export interface FindingForApply {
  id: number;
  projectId: number;
  summary: string;
  proposal: ProposedChange;
}

export interface ApplyOutcome {
  targetKind: string;
  targetRef: string | null;
  description: string;
  before: string | null;
  after: string | null;
  /** Set for a global file: the finding waits for Dave's manual change. */
  manualChange: ManualChange | null;
  taskId: number | null;
}

interface Plan {
  preview: ApplyPreview;
  /** Runs the change. Present only when ACC can make it. */
  run: ((now: string) => Promise<ApplyOutcome> | ApplyOutcome) | null;
}

export class ProposalApplier {
  constructor(private readonly deps: ProposalDeps) {}

  async preview(f: FindingForApply): Promise<ApplyPreview> {
    return (await this.plan(f)).preview;
  }

  /** Applies the change when the plan key still matches. */
  async apply(f: FindingForApply, planKey: string, now: string, opts: { taskPlanKey?: string | null } = {}): Promise<{ preview: ApplyPreview; outcome: ApplyOutcome }> {
    const plan = await this.plan(f, opts.taskPlanKey ?? null);
    if (plan.preview.planKey !== planKey) {
      throw new ConflictError('The change differs from the preview that Dave saw. Review the new preview.', { preview: plan.preview });
    }
    if (plan.preview.problems.length || !plan.run) {
      throw new ConflictError('The preview has problems, so ACC changed nothing.', { preview: plan.preview });
    }
    return { preview: plan.preview, outcome: await plan.run(now) };
  }

  private async plan(f: FindingForApply, taskPlanKey: string | null = null): Promise<Plan> {
    const p = f.proposal;
    switch (p.kind) {
      case 'project_rule':
        return this.planProjectRule(f, p);
      case 'project_permission_rule':
        return this.planPermissionRule(f, p);
      case 'project_agent':
      case 'project_skill':
        return this.planProjectAgent(f, p);
      case 'permission_bundle':
        return this.planBundle(f, p);
      case 'global_claude_md':
      case 'global_style_examples':
        return this.planGlobalFile(f, p);
      case 'plugin_skill':
      case 'plugin_agent':
        return this.planPlugin(f, p, taskPlanKey);
      default:
        throw new InvalidInputError(`ACC can't apply a change of kind "${String((p as { kind: unknown }).kind)}".`);
    }
  }

  // -------------------------------------------------------------------------
  // 1. ACC project rule

  private planProjectRule(f: FindingForApply, p: ProposedChange): Plan {
    const db = this.deps.db;
    const text = p.text?.trim() ?? '';
    const rules = (db.prepare('SELECT text FROM project_rules WHERE project_id = ? AND enabled = 1 ORDER BY id').all(f.projectId) as { text: string }[]).map((r) => r.text);
    const name = projectName(db, f.projectId);
    const problems: string[] = [];
    if (!text) problems.push('The proposed rule is empty.');
    if (text.length > 4000) problems.push('The proposed rule is longer than 4,000 characters.');
    if (rules.includes(text)) problems.push('The project already has this rule.');
    const before = numbered(rules);
    const after = numbered([...rules, text]);
    const preview = this.finish(f, {
      description: [
        `ACC adds this rule to the system prompt of every ACC session in ${name}: "${text}"`,
        'The rule reaches every worktree of the project at the next session.',
        "ACC changes only its own database. The project's repo stays unchanged.",
      ],
      before,
      after,
      acc: true,
      problems,
      state: { rules },
    });
    return {
      preview,
      run: (now) => {
        const r = db
          .prepare("INSERT INTO project_rules (project_id, text, source, finding_id, enabled, created_at, updated_at) VALUES (?, ?, 'finding', ?, 1, ?, ?)")
          .run(f.projectId, text, f.id, now, now);
        return { targetKind: p.kind, targetRef: `project_rules:${Number(r.lastInsertRowid)}`, description: preview.description[0]!, before, after, manualChange: null, taskId: null };
      },
    };
  }

  // -------------------------------------------------------------------------
  // 2. ACC project permission rule

  private planPermissionRule(f: FindingForApply, p: ProposedChange): Plan {
    const db = this.deps.db;
    const behavior = p.behavior === 'deny' ? 'deny' : p.behavior === 'allow' ? 'allow' : null;
    const rule = p.rule?.trim() ?? '';
    const problems: string[] = [];
    const warnings: string[] = [];
    if (!behavior) problems.push('The proposal does not say whether to allow or deny.');
    const check = validateRule(rule);
    if (check.error) problems.push(check.error);
    if (check.warning) warnings.push(check.warning);
    const existing = db.prepare('SELECT behavior, rule FROM project_permission_rules WHERE project_id = ? ORDER BY id').all(f.projectId) as {
      behavior: string;
      rule: string;
    }[];
    if (existing.some((r) => r.behavior === behavior && r.rule === rule)) problems.push('The project already has this permission rule.');
    if (behavior === 'allow') {
      warnings.push("ACC's baseline deny list still applies, so this rule never allows a merge, a push to a base branch, or a production deploy.");
      const command = /^Bash\((.*?)(?::\*)?\)$/.exec(rule)?.[1];
      if (command && !checkBaseline(command, { currentBranch: null, upstream: null, baseBranch: null, defaultBranch: null, productionTargets: [] }).allowed) {
        problems.push(`The baseline deny list blocks "${command}", so ACC won't propose to allow it.`);
      }
    }
    const fmt = (list: { behavior: string; rule: string }[]) => (list.length ? list.map((r) => `${r.behavior}: ${r.rule}`).join('\n') : '(none)');
    const before = fmt(existing);
    const after = fmt([...existing, { behavior: behavior ?? '?', rule }]);
    const name = projectName(db, f.projectId);
    const preview = this.finish(f, {
      description: [
        `ACC adds the ${behavior ?? 'unknown'} rule "${rule}" to every ACC session in ${name}.`,
        "ACC changes only its own database. The project's files stay unchanged.",
      ],
      before,
      after,
      acc: true,
      problems,
      warnings,
      state: { existing },
    });
    return {
      preview,
      run: (now) => {
        const r = db
          .prepare(
            `INSERT INTO project_permission_rules (project_id, behavior, rule, source, created_at) VALUES (?, ?, ?, 'finding', ?)
             ON CONFLICT (project_id, behavior, rule) DO NOTHING`,
          )
          .run(f.projectId, behavior, rule, now);
        return {
          targetKind: p.kind,
          targetRef: `project_permission_rules:${Number(r.lastInsertRowid)}`,
          description: preview.description[0]!,
          before,
          after,
          manualChange: null,
          taskId: null,
        };
      },
    };
  }

  // -------------------------------------------------------------------------
  // 3. ACC project agent or skill

  private planProjectAgent(f: FindingForApply, p: ProposedChange): Plan {
    const db = this.deps.db;
    const kind = p.kind === 'project_skill' ? 'skill' : 'agent';
    const name = (p.name ?? '').trim().toLowerCase();
    const description = (p.description ?? '').trim();
    const prompt = (p.text ?? '').trim();
    const problems: string[] = [];
    if (!AGENT_NAME.test(name)) problems.push(`The ${kind} name must use lowercase letters, digits, and hyphens, and be at most 64 characters long.`);
    if (!description) problems.push(`The ${kind} needs a description.`);
    if (!prompt) problems.push(`The ${kind} needs ${kind === 'agent' ? 'a prompt' : 'instructions'}.`);
    const current = AGENT_NAME.test(name) ? getProjectAgent(db, f.projectId, kind, name) : null;
    const show = (a: { description: string; prompt: string; tools?: string[] | null; model?: string | null } | null) =>
      a
        ? [`Description: ${a.description}`, a.tools?.length ? `Tools: ${a.tools.join(', ')}` : null, a.model ? `Model: ${a.model}` : null, '', a.prompt]
            .filter((x) => x !== null)
            .join('\n')
        : null;
    const proj = projectName(db, f.projectId);
    const preview = this.finish(f, {
      description: [
        current
          ? `ACC replaces the project ${kind} "${name}" in ${proj} with the version below.`
          : `ACC adds the project ${kind} "${name}" to ${proj}.`,
        kind === 'agent'
          ? 'ACC passes project agents to every new ACC session in the project.'
          : 'ACC stores project skills, but it does not pass them to sessions yet.',
        "ACC changes only its own database. The project's repo stays unchanged.",
      ],
      before: show(current),
      after: show({ description, prompt, tools: p.tools ?? null, model: p.model ?? null }),
      acc: true,
      problems,
      state: { current: current ? { d: current.description, p: current.prompt, t: current.tools, m: current.model } : null },
    });
    return {
      preview,
      run: (now) => {
        const a = upsertProjectAgent(db, f.projectId, { kind, name, description, prompt, tools: p.tools ?? null, model: p.model ?? null, source: 'finding', findingId: f.id }, now);
        return { targetKind: p.kind, targetRef: `project_agents:${a.id}`, description: preview.description[0]!, before: preview.before, after: preview.after, manualChange: null, taskId: null };
      },
    };
  }

  // -------------------------------------------------------------------------
  // 4. Permission bundle

  private planBundle(f: FindingForApply, p: ProposedChange): Plan {
    const catalog = this.deps.catalog;
    const behavior = p.behavior === 'deny' ? 'deny' : p.behavior === 'allow' ? 'allow' : null;
    const rule = p.rule?.trim() ?? '';
    const problems: string[] = [];
    const warnings: string[] = [];
    const bundle = catalog && p.name ? catalog.bundles.getByName(p.name) : null;
    if (!catalog) problems.push('The catalog is not available.');
    else if (!bundle) problems.push(`ACC has no permission bundle named "${p.name ?? ''}".`);
    if (!behavior) problems.push('The proposal does not say whether to allow or deny.');
    const check = validateRule(rule);
    if (check.error) problems.push(check.error);
    if (check.warning) warnings.push(check.warning);
    const list = bundle && behavior ? bundle[behavior] : [];
    if (list.includes(rule)) problems.push(`The bundle already has the ${behavior} rule "${rule}".`);
    warnings.push('Projects that already used the bundle keep their settings. The change reaches projects that use the bundle later.');
    const fmt = (b: { allow: string[]; deny: string[] } | null) => (b ? `allow:\n${b.allow.join('\n') || '(none)'}\n\ndeny:\n${b.deny.join('\n') || '(none)'}` : null);
    const afterBundle = bundle && behavior ? { ...bundle, [behavior]: [...bundle[behavior], rule] } : null;
    const preview = this.finish(f, {
      description: [`ACC adds the ${behavior ?? 'unknown'} rule "${rule}" to the permission bundle "${bundle?.name ?? p.name ?? ''}".`],
      before: fmt(bundle),
      after: fmt(afterBundle),
      acc: true,
      problems,
      warnings,
      state: { bundle: bundle ? { id: bundle.id, allow: bundle.allow, deny: bundle.deny } : null },
    });
    return {
      preview,
      run: (now) => {
        catalog!.bundles.update(bundle!.id, { [behavior!]: [...bundle![behavior!], rule] }, now);
        return { targetKind: p.kind, targetRef: `bundle:${bundle!.id}`, description: preview.description[0]!, before: preview.before, after: preview.after, manualChange: null, taskId: null };
      },
    };
  }

  // -------------------------------------------------------------------------
  // 5. Dave's global files

  private planGlobalFile(f: FindingForApply, p: ProposedChange): Plan {
    const change = this.manualChange(p);
    const current = readOrNull(change.readPath);
    const problems: string[] = [];
    const warnings: string[] = [];
    if (!change.text.trim()) problems.push('The proposal has no text to add.');
    if (current === null) warnings.push(`ACC can't read ${change.readPath}, so it can't check the change later.`);
    if (current !== null && change.action === 'replace' && !normalize(current).includes(normalize(change.find ?? ''))) {
      problems.push(`The text to replace is no longer in ${change.file}.`);
    }
    if (current !== null && normalize(current).includes(normalize(change.text)) && change.action === 'append') {
      warnings.push(`${change.file} already holds this text. The check will pass at once.`);
    }
    const after = current === null ? null : change.action === 'replace' ? current.replace(change.find!, change.text) : `${current.replace(/\s*$/, '')}\n\n${change.text}\n`;
    const preview = this.finish(f, {
      description: [
        `ACC can't write ${change.file}, because its container mounts the file read-only.`,
        `Confirm to get the exact change to make by hand in ${change.hostPath ?? `~/.claude/${change.file}`}.`,
        'ACC then checks the file to see that the change is there.',
      ],
      before: current,
      after,
      acc: false,
      manualChange: change,
      problems,
      warnings,
      state: { current: current === null ? null : hash(current) },
    });
    return {
      preview,
      run: () => ({ targetKind: p.kind, targetRef: change.file, description: preview.description[1]!, before: current, after, manualChange: change, taskId: null }),
    };
  }

  manualChange(p: ProposedChange): ManualChange {
    const file = p.kind === 'global_style_examples' ? 'style-examples.md' : 'CLAUDE.md';
    const readPath = file === 'CLAUDE.md' ? this.deps.globalFiles.claudeMd : this.deps.globalFiles.styleExamples;
    const home = this.deps.globalFiles.hostHome;
    const hostPath = home ? joinHost(home, '.claude', file) : null;
    const text = (p.text ?? '').trim();
    const find = p.replaceText?.trim() || null;
    const where = hostPath ?? `~/.claude/${file}`;
    const instructions = find
      ? [
          `Open ${where} on the host.`,
          'Find the exact text under "Find" below.',
          'Replace it with the exact text under "Replace with".',
          'Save the file, and then press Check in ACC.',
        ]
      : [`Open ${where} on the host.`, 'Add the exact text under "Add" at the end of the file.', 'Save the file, and then press Check in ACC.'];
    return { file, readPath, hostPath, action: find ? 'replace' : 'append', find, text, instructions };
  }

  /** Checks that Dave made the manual change (spec section 6.19, item 16). */
  checkManualChange(change: ManualChange): { done: boolean; message: string } {
    const current = readOrNull(change.readPath);
    if (current === null) return { done: false, message: `ACC can't read ${change.readPath}.` };
    const has = normalize(current).includes(normalize(change.text));
    const findGone = !change.find || normalize(change.text).includes(normalize(change.find)) || !normalize(current).includes(normalize(change.find));
    if (has && findGone) return { done: true, message: `${change.file} holds the change.` };
    if (!has) return { done: false, message: `${change.file} does not hold the new text yet.` };
    return { done: false, message: `${change.file} still holds the old text.` };
  }

  // -------------------------------------------------------------------------
  // 6. A skill or agent inside a plugin

  private async planPlugin(f: FindingForApply, p: ProposedChange, taskPlanKey: string | null): Promise<Plan> {
    const problems: string[] = [];
    const warnings: string[] = [];
    const plugin = this.findPlugin(p.name ?? '');
    let offer: PluginTaskOffer | null = null;
    if (!plugin) {
      problems.push(`ACC found no plugin in its catalog for "${p.name ?? ''}".`);
    } else {
      const project = this.projectForSource(plugin.source);
      if (!project) {
        problems.push(
          `ACC can't change the installed plugin ${plugin.key}, and its source repo is not a project in the workspace. Make the change in the plugin's repo by hand.`,
        );
      } else {
        const what = p.kind === 'plugin_agent' ? 'agent' : 'skill';
        const task = {
          name: clip(`Improve the ${plugin.item ?? plugin.key} ${what}: ${p.summary}`, 120),
          description: [
            `ACC's judge found this problem in a conversation in another project.`,
            '',
            `What went wrong: ${f.summary}`,
            '',
            `Proposed change to the ${what} ${plugin.item ?? ''} in plugin ${plugin.key}:`,
            p.text ?? p.summary,
          ].join('\n'),
        };
        let taskPreview: unknown = null;
        let taskPreviewError: string | null = null;
        if (this.deps.tasks) {
          try {
            taskPreview = await this.deps.tasks.preview(project.id, task);
            const tp = taskPreview as { problems?: string[] };
            if (tp.problems?.length) problems.push(...tp.problems.map((x) => `The task can't start: ${x}`));
          } catch (err) {
            taskPreviewError = err instanceof Error ? err.message : String(err);
            problems.push(`ACC could not preview the task: ${taskPreviewError}`);
          }
        } else {
          problems.push('The task service is not available.');
        }
        offer = { pluginKey: plugin.key, projectId: project.id, projectName: project.name, task, taskPreview, taskPreviewError };
      }
    }
    const preview = this.finish(f, {
      description: offer
        ? [
            `ACC can't change the installed plugin ${offer.pluginKey}, because plugins are installed copies.`,
            `Confirm to start a task in ${offer.projectName}, the plugin's source repo, with the finding as its description.`,
          ]
        : [`ACC can't change the installed plugin, because plugins are installed copies.`],
      before: null,
      after: offer ? `${offer.task.name}\n\n${offer.task.description}` : null,
      acc: false,
      taskOffer: offer,
      problems,
      warnings,
      state: { offer: offer ? { p: offer.projectId, t: offer.task } : null },
    });
    return {
      preview,
      run: offer
        ? async () => {
            const planKey = taskPlanKey ?? (offer!.taskPreview as { planKey?: string } | null)?.planKey;
            if (!planKey) throw new InvalidInputError('The confirm call needs the task preview\'s plan key as "taskPlanKey".');
            const created = await this.deps.tasks!.create(offer!.projectId, { ...offer!.task, planKey });
            return {
              targetKind: p.kind,
              targetRef: `task:${created.id}`,
              description: `ACC started the task "${offer!.task.name}" in ${offer!.projectName}.`,
              before: null,
              after: preview.after,
              manualChange: null,
              taskId: created.id,
            };
          }
        : null,
    };
  }

  /**
   * The plugin that a catalog key or plugin name names, and the workspace
   * project that holds its source repo. Milestone M14 uses it to offer a task
   * in the plugin's repo for an adopted agent (spec section 6.20, item 19).
   */
  pluginTarget(ref: string): { pluginKey: string; item: string | null; project: { id: number; name: string } | null } | null {
    const plugin = this.findPlugin(ref);
    if (!plugin) return null;
    return { pluginKey: plugin.key, item: plugin.item, project: this.projectForSource(plugin.source) };
  }

  private findPlugin(ref: string): { key: string; item: string | null; source: Record<string, unknown> | null } | null {
    const store = this.deps.catalog?.store;
    const name = ref.trim();
    if (!store || !name) return null;
    let item = store.getByKey(name);
    if (!item) {
      const matches = store.list({ includeMissing: true }).filter((i) => (i.kind === 'skill' || i.kind === 'agent' || i.kind === 'plugin') && i.name === name);
      item = matches.find((i) => i.kind !== 'plugin') ?? matches[0] ?? null;
    }
    if (!item) return null;
    const pluginKey = item.kind === 'plugin' ? item.key : item.pluginKey;
    if (!pluginKey) return null;
    const plugin = store.getByKey(pluginKey);
    return { key: pluginKey, item: item.kind === 'plugin' ? null : item.name, source: plugin?.details.marketplaceSource ?? null };
  }

  /** Matches a marketplace source, such as { source: "github", repo: "thedavidhanks/github-workflows" }, to a project's remote. */
  private projectForSource(source: Record<string, unknown> | null): { id: number; name: string } | null {
    const want = sourceRepo(source);
    if (!want) return null;
    const rows = this.deps.db.prepare('SELECT id, name, git_remote FROM projects WHERE missing = 0 AND git_remote IS NOT NULL').all() as {
      id: number;
      name: string;
      git_remote: string;
    }[];
    const hit = rows.find((r) => normalizeRepo(r.git_remote) === want);
    return hit ? { id: hit.id, name: hit.name } : null;
  }

  // -------------------------------------------------------------------------

  private finish(
    f: FindingForApply,
    x: {
      description: string[];
      before: string | null;
      after: string | null;
      acc: boolean;
      problems: string[];
      warnings?: string[];
      manualChange?: ManualChange | null;
      taskOffer?: PluginTaskOffer | null;
      state: unknown;
    },
  ): ApplyPreview {
    const planKey = hash(JSON.stringify({ id: f.id, proposal: f.proposal, state: x.state, before: x.before, after: x.after }));
    return {
      findingId: f.id,
      kind: f.proposal.kind,
      description: x.description,
      before: x.before,
      after: x.after,
      acc: x.acc,
      manualChange: x.manualChange ?? null,
      taskOffer: x.taskOffer ?? null,
      warnings: x.warnings ?? [],
      problems: x.problems,
      planKey,
    };
  }
}

/** "github.com/owner/name" for a marketplace source, or null. */
export function sourceRepo(source: Record<string, unknown> | null): string | null {
  if (!source) return null;
  const kind = typeof source.source === 'string' ? source.source : null;
  if (kind === 'github' && typeof source.repo === 'string') return normalizeRepo(`github.com/${source.repo}`);
  const url = typeof source.url === 'string' ? source.url : typeof source.repo === 'string' ? source.repo : null;
  return url ? normalizeRepo(url) : null;
}

/** Lowercase "host/owner/name" without the scheme, the user, the port, or ".git". */
export function normalizeRepo(url: string): string {
  let s = url.trim().toLowerCase();
  s = s.replace(/^[a-z+]+:\/\//, '');
  s = s.replace(/^[^@/]+@/, '');
  s = s.replace(/^([^/:]+):(?!\d+\/)/, '$1/');
  s = s.replace(/^([^/:]+):\d+\//, '$1/');
  s = s.replace(/\.git$/, '').replace(/\/+$/, '');
  return s;
}

function projectName(db: Db, id: number): string {
  const r = db.prepare('SELECT name FROM projects WHERE id = ?').get(id) as { name: string } | undefined;
  if (!r) throw new NotFoundError('Project not found.');
  return r.name;
}

function numbered(list: string[]): string {
  return list.length ? list.map((r, i) => `${i + 1}. ${r}`).join('\n') : '(none)';
}

function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** Collapses whitespace, so a change with other line breaks still counts. */
export function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

function clip(text: string, n: number): string {
  return text.length > n ? `${text.slice(0, n - 3)}...` : text;
}

/** Joins a host path with the host's separator. */
function joinHost(home: string, ...parts: string[]): string {
  if (/^[a-zA-Z]:[\\/]/.test(home) || home.includes('\\')) return [home.replace(/[\\/]+$/, ''), ...parts].join('\\');
  return path.posix.join(home, ...parts);
}
