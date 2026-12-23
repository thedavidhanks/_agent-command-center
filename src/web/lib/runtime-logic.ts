// Pure logic for the milestone M17 parts: the ACC container offer, the
// template and add-on picker, the effective setup comparison, the description
// and keywords editor, and the task model pin. Vitest checks these functions
// without a browser.
import type { RuntimeSource, SetupItemKind, SetupRow } from '../../shared/effective-setup.js';
import type { AccAddon, AccTemplate, CapabilityItem, DefinitionPlan, RuntimeStatus } from '../../shared/runtime.js';
import type { Account } from '../../shared/types.js';
import { joinAnd } from './phase3-logic.js';

// ---- The ACC container offer (spec section 6.4, items 5 and 7) ----

/** The capability items that failed. */
export function failedItems(status: Pick<RuntimeStatus, 'capability'> | null): CapabilityItem[] {
  return status?.capability?.items.filter((i) => i.status === 'fail') ?? [];
}

/**
 * True when the project page should offer an ACC container: the project uses
 * its repo dev container, and that container failed the capability check.
 * A pending choice has its own panel, so it doesn't count here.
 */
export function offersAccContainer(status: Pick<RuntimeStatus, 'choice' | 'choicePending' | 'capability'> | null): boolean {
  return !!status && status.choice === 'devcontainer' && !status.choicePending && failedItems(status).length > 0;
}

/** One full sentence that counts the failed checks. */
export function failureHeadline(status: Pick<RuntimeStatus, 'capability'>): string {
  const total = status.capability?.items.length ?? 0;
  const failed = failedItems(status).length;
  return `The repo's dev container failed ${failed} of ${total} ${total === 1 ? 'check' : 'checks'}.`;
}

// ---- The template and add-on picker (spec section 6.4, item 4) ----

export const TEMPLATE_LABEL: Record<AccTemplate | 'none', string> = {
  none: 'Base image only',
  node: 'Node',
  python: 'Python',
  salesforce: 'Salesforce',
};

export const ADDON_LABEL: Record<AccAddon, string> = {
  playwright: 'Playwright browser',
  bitbucket: 'Bitbucket login',
};

/** Only work projects can use the Salesforce template (spec section 6.4, item 5). */
export function templateAllowedFor(account: Account, template: AccTemplate | 'none'): boolean {
  return template !== 'salesforce' || account === 'work';
}

/** Only work projects can use the Bitbucket login add-on (spec section 6.4, item 5). */
export function addonAllowedFor(account: Account, addon: AccAddon): boolean {
  return addon !== 'bitbucket' || account === 'work';
}

/** Why a choice is off for this account, as one full sentence, or null when it is allowed. */
export function workOnlyReason(account: Account, choice: AccTemplate | AccAddon | 'none'): string | null {
  if (account === 'work') return null;
  if (choice === 'salesforce') return `Only work projects can use the Salesforce template. This project's account is ${account}.`;
  if (choice === 'bitbucket') return `Only work projects can use the Bitbucket login. This project's account is ${account}.`;
  return null;
}

/** "Base image only", "Node", or "Node with the Playwright browser". */
export function definitionSummary(template: AccTemplate | null, addons: AccAddon[]): string {
  const base = TEMPLATE_LABEL[template ?? 'none'];
  if (addons.length === 0) return base;
  return `${base} with the ${joinAnd(addons.map((a) => ADDON_LABEL[a]))}`;
}

/** The confirm button's label. It names each file that it writes (DESIGN.md, "name the change"). */
export function definitionConfirmLabel(plan: DefinitionPlan): string {
  const changed = plan.files.filter((f) => f.changed).map((f) => f.relPath);
  if (changed.length === 0) return 'Nothing to write';
  return `Write ${joinAnd(changed)}`;
}

/** One full sentence per file in the plan. */
export function definitionFileSentences(plan: DefinitionPlan): string[] {
  return plan.files.map((f) => {
    if (!f.changed) return `ACC leaves ${f.relPath} as it is.`;
    return f.existed ? `ACC rewrites ${f.relPath}.` : `ACC creates ${f.relPath}.`;
  });
}

// ---- The effective setup (spec section 6.12, item 4) ----

export type RowMark = 'both' | 'missing' | 'extra';

export function rowMark(row: Pick<SetupRow, 'inFiles' | 'inRuntime'>): RowMark {
  if (row.inFiles && !row.inRuntime) return 'missing';
  if (!row.inFiles && row.inRuntime) return 'extra';
  return 'both';
}

export const MARK_LABEL: Record<RowMark, string> = {
  both: 'In both',
  missing: 'Missing in the runtime',
  extra: 'Only in the runtime',
};

export const KIND_TITLE: Record<SetupItemKind, string> = {
  plugin: 'Plugins',
  skill: 'Skills',
  agent: 'Agents',
  mcp: 'MCP servers',
};

const SOURCE_LABEL: Record<RuntimeSource, string> = {
  user: 'user settings',
  project: 'project settings',
  local: 'settings.local.json',
  plugin: 'a plugin',
  '.mcp.json': '.mcp.json',
  'user config': 'the user config',
  'project config': "the user config's project entry",
};

/** Where the runtime gets an item, in plain words. */
export function sourceLabel(row: Pick<SetupRow, 'runtimeSource' | 'plugin'>): string {
  if (!row.runtimeSource) return 'Not seen';
  if (row.runtimeSource === 'plugin' && row.plugin) return `the plugin ${row.plugin}`;
  return SOURCE_LABEL[row.runtimeSource];
}

/** The rows of one kind, with the missing ones first. */
export function rowsOfKind(rows: SetupRow[], kind: SetupItemKind): SetupRow[] {
  const rank: Record<RowMark, number> = { missing: 0, both: 1, extra: 2 };
  return rows.filter((r) => r.kind === kind).sort((a, b) => rank[rowMark(a)] - rank[rowMark(b)] || a.name.localeCompare(b.name));
}

/** "1 item is missing in the runtime." or "Every item in the files is in the runtime." */
export function setupHeadline(rows: SetupRow[], fileDifferences: number): string[] {
  const missing = rows.filter((r) => rowMark(r) === 'missing').length;
  const extra = rows.filter((r) => rowMark(r) === 'extra').length;
  const out: string[] = [];
  if (missing === 0 && fileDifferences === 0) out.push("The runtime sees everything that the project's files set up.");
  if (missing > 0) out.push(`${missing === 1 ? '1 item from the files is' : `${missing} items from the files are`} missing in the runtime.`);
  if (fileDifferences > 0) out.push(`${fileDifferences === 1 ? '1 project file differs' : `${fileDifferences} project files differ`} between the folder and the runtime.`);
  if (extra > 0) out.push(`The runtime also sees ${extra === 1 ? '1 item' : `${extra} items`} that the project's files don't mention.`);
  return out;
}

// ---- The description and keywords (spec section 6.3, item 5) ----

/** Splits typed keywords on commas and new lines. It lowercases, trims, and drops repeats, like the server. */
export function parseKeywords(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[,\n]/)) {
    const k = raw.trim().toLowerCase().slice(0, 60);
    if (k && !out.includes(k)) out.push(k);
  }
  return out.slice(0, 60);
}

export function keywordsText(keywords: string[]): string {
  return keywords.join(', ');
}

/** True when the typed text would change the stored description or keywords. */
export function descriptionDirty(stored: { description: string | null; keywords: string[] }, description: string, keywordsTyped: string): boolean {
  if (description.trim() !== (stored.description ?? '').trim()) return true;
  return keywordsText(parseKeywords(keywordsTyped)) !== keywordsText(stored.keywords);
}

// ---- The task model pin (spec section 6.20, item 11) ----

export interface ModelChoice {
  alias: 'opus' | 'sonnet' | 'haiku';
  label: string;
  model: string;
}

/** The select value for a stored pin: "" for none, an alias, or "other" with the typed ID. */
export function pinToChoice(pin: string | null, choices: ModelChoice[]): { select: string; other: string } {
  if (!pin) return { select: '', other: '' };
  const alias = choices.find((c) => c.alias === pin.trim().toLowerCase());
  return alias ? { select: alias.alias, other: '' } : { select: 'other', other: pin };
}

/** The pin to save, or null to clear it. */
export function choiceToPin(select: string, other: string): string | null {
  if (select === '') return null;
  if (select === 'other') return other.trim() || null;
  return select;
}

/** How the task page shows a pin. */
export function pinLabel(pin: string | null, choices: ModelChoice[]): string {
  if (!pin) return 'No pin';
  const alias = choices.find((c) => c.alias === pin.trim().toLowerCase());
  return alias ? `${alias.label} (${alias.model})` : pin;
}

/** The sentence after a save. */
export function pinSavedSentence(pin: string | null, choices: ModelChoice[]): string {
  if (!pin) return "ACC removed the pin. New conversations use the project's model rules.";
  return `ACC pinned ${pinLabel(pin, choices)}. Conversations that start from now on use it.`;
}
