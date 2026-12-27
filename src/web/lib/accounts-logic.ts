// Pure logic for the accounts (Phase 8 spec section 5) and for the model
// settings on the Settings page (milestone M18). test/web-accounts.test.ts
// covers it.
import type { AccountRepo } from '../../shared/add-project.js';
import {
  ACCOUNT_KINDS,
  KIND_NAMES,
  LABEL_MAX,
  type AccountInput,
  type AccountKind,
  type AccountPatch,
  type AccountPrefill,
  type AccountView,
  type AsanaAccountSettings,
  type BitbucketAccountSettings,
  type NasAccountSettings,
  type OwnerMap,
  type RemoteKind,
  type VcKind,
} from '../../shared/account-model.js';
import type { ModelSettings, ModelSettingsChange } from '../../shared/accounts.js';

export type Tone = 'ok' | 'warn' | 'danger' | 'neutral';

// ---- Names -------------------------------------------------------------------

/** "Volunteer (GitHub)", for a place that does not name the kind itself (Phase 8 spec section 3, item 5). */
export function accountName(a: Pick<AccountView, 'displayName' | 'kind'>): string {
  return `${a.displayName} (${KIND_NAMES[a.kind]})`;
}

/** The name that a project row shows for its account. An unknown ID never shows a raw ID. */
export function accountNameById(accounts: AccountView[] | null, id: string | null): string | null {
  if (id === null) return null;
  const a = accounts?.find((x) => x.id === id);
  return a ? accountName(a) : null;
}

/** The tag beside each account. The word names the state, so colour never carries it alone. */
export function accountTag(a: Pick<AccountView, 'kind' | 'secretConfigured' | 'readyToCheck' | 'lastCheck' | 'settings'>): { text: string; tone: Tone } {
  if (!a.secretConfigured) {
    return { text: a.kind === 'github' ? 'needs a sign-in' : a.kind === 'nas' ? 'needs a key' : 'needs a token', tone: 'warn' };
  }
  if (!a.readyToCheck) return { text: 'needs a trusted host key', tone: 'warn' };
  if (needsWorkspace(a)) return { text: 'needs a workspace', tone: 'warn' };
  if (!a.lastCheck) return { text: 'not checked', tone: 'neutral' };
  return a.lastCheck.ok ? { text: 'check passed', tone: 'ok' } : { text: 'check failed', tone: 'danger' };
}

/** True for an Asana account whose workspace Dave has not picked yet. */
export function needsWorkspace(a: Pick<AccountView, 'kind' | 'settings'>): boolean {
  return a.kind === 'asana' && !(a.settings as AsanaAccountSettings | null)?.workspaceGid;
}

/** True once the account's own check passed and nothing is left to set up. */
export function accountReady(a: Pick<AccountView, 'kind' | 'secretConfigured' | 'lastCheck' | 'settings'>): boolean {
  return a.secretConfigured && a.lastCheck?.ok === true && !needsWorkspace(a);
}

/** Why the version control step can't end yet, or null when it can. It names the one next step (Phase 8 spec section 4.3). */
export function vcStepBlocked(accounts: AccountView[]): string | null {
  const vc = accounts.filter((a) => isVcKind(a.kind));
  if (vc.some((a) => a.lastCheck?.ok)) return null;
  if (vc.length === 0) return 'Add an account before you can go on.';
  const open = vc.filter((a) => !a.readyToCheck);
  if (open.length < vc.length) return 'One account must pass its check before you can go on.';
  if (open.length > 1) return 'Finish one of these accounts before you can go on.';
  const a = open[0]!;
  return a.kind === 'github' ? `Sign in to ${a.displayName} before you can go on.` : `Finish the steps for ${a.displayName} before you can go on.`;
}

export function usedByText(a: Pick<AccountView, 'projects'>): string {
  const n = a.projects.length;
  return n === 0 ? 'No project uses it' : `Used by ${n} ${n === 1 ? 'project' : 'projects'}`;
}

/** The accounts by kind, in the order that the pages show them. */
export function groupAccounts(accounts: AccountView[]): { kind: AccountKind; accounts: AccountView[] }[] {
  return ACCOUNT_KINDS.map((kind) => ({
    kind,
    accounts: accounts.filter((a) => a.kind === kind).sort((x, y) => x.displayName.localeCompare(y.displayName, undefined, { sensitivity: 'base' })),
  }));
}

export const isVcKind = (kind: AccountKind): kind is VcKind => kind !== 'asana';

/** "a GitHub account", "an Asana account". */
export function kindPhrase(kind: AccountKind): string {
  return `${kind === 'asana' ? 'an' : 'a'} ${KIND_NAMES[kind]} account`;
}

// ---- Pickers (Phase 8 spec section 5.4) ----------------------------------------

export const ANY_REMOTE: RemoteKind = { kind: null, supported: true };

/** The version-control accounts that fit a remote. */
export function vcChoices(accounts: AccountView[], remote: RemoteKind): AccountView[] {
  return groupAccounts(accounts)
    .filter((g) => isVcKind(g.kind) && (remote.kind === null || g.kind === remote.kind))
    .flatMap((g) => g.accounts);
}

/**
 * The account that a picker should hold after a preview. Dave's own choice
 * stays while it fits the remote. Otherwise the server's suggestion applies.
 */
export function fitVcAccount(o: { current: string | null; touched: boolean; suggested: string | null; remote: RemoteKind; accounts: AccountView[] }): string | null {
  const fits = (id: string | null) => id === null || vcChoices(o.accounts, o.remote).some((a) => a.id === id);
  if (o.touched && fits(o.current)) return o.current;
  return o.suggested !== null && fits(o.suggested) ? o.suggested : fits(o.current) ? o.current : null;
}

/** Reads the host from an https, ssh, or git@host:path URL. */
function hostOf(url: string): { host: string; ssh: boolean } | null {
  const scp = /^[\w.-]+@([\w.-]+):(?!\/\/)/.exec(url);
  if (scp) return { host: scp[1]!.toLowerCase(), ssh: true };
  const m = /^(https?|ssh|git\+ssh):\/\/(?:[^@/]*@)?([^/:?#]+)/i.exec(url);
  return m ? { host: m[2]!.toLowerCase(), ssh: !m[1]!.toLowerCase().startsWith('http') } : null;
}

/**
 * The kind of account that a remote needs, worked out in the browser so a
 * picker can narrow before a preview. The server checks again on every save.
 */
export function remoteKindOf(url: string | null, accounts: AccountView[]): RemoteKind {
  const text = url?.trim() ?? '';
  if (!text) return ANY_REMOTE;
  const h = hostOf(text);
  if (!h) return ANY_REMOTE;
  if (h.host === 'github.com' || h.host === 'ssh.github.com') return { kind: 'github', supported: true };
  if (['bitbucket.org', 'ssh.bitbucket.org', 'altssh.bitbucket.org'].includes(h.host)) return { kind: 'bitbucket', supported: true };
  const nas = h.ssh && accounts.some((a) => a.kind === 'nas' && (a.settings as NasAccountSettings | null)?.host.toLowerCase() === h.host);
  return nas ? { kind: 'nas', supported: true } : { kind: null, supported: false };
}

/** The repos whose name holds every word of the filter. The picked repo always stays, so the filter never hides the choice. */
export function filterRepos(repos: AccountRepo[], filter: string, pickedUrl: string): AccountRepo[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  return repos.filter((r) => r.url === pickedUrl || words.every((w) => r.name.toLowerCase().includes(w)));
}

/** The sentence under a version-control picker. It says why the list is short. */
export function vcPickerHint(remote: RemoteKind, count: number): string {
  if (!remote.supported) return 'ACC doesn\u2019t know the host of this remote, so any account fits. "None" gives the project no token and no commit identity.';
  if (remote.kind === null) return 'ACC signs in and commits as this account. "None" gives the project no token and no commit identity.';
  const kind = KIND_NAMES[remote.kind];
  if (count === 0) return `The remote needs a ${kind} account, and ACC has none yet. Add one, or choose "None".`;
  return `The remote is on ${remote.kind === 'nas' ? 'the NAS' : kind}, so the list shows only ${kind} accounts.`;
}

// ---- The account form -----------------------------------------------------------

/** Every field as text. The form shows only the fields of its own kind. */
export type AccountDraft = Record<string, string>;

export interface AccountField {
  name: string;
  label: string;
  hint?: string;
  type?: 'text' | 'email' | 'password' | 'number';
  mono?: boolean;
  optional?: boolean;
  wide?: boolean;
  placeholder?: string;
}

const COMMIT_FIELDS: AccountField[] = [
  { name: 'commitName', label: 'Commit name', hint: 'Agents commit under this name.' },
  { name: 'commitEmail', label: 'Commit email', type: 'email', hint: 'Use an address that the service knows.' },
];

const TOKEN_HINT = 'ACC keeps the token in its own data folder and never shows it again.';

export const ACCOUNT_FIELDS: Record<AccountKind, AccountField[]> = {
  github: [{ name: 'login', label: 'GitHub login', mono: true, hint: 'The user name, without the @ sign.' }, ...COMMIT_FIELDS],
  bitbucket: [
    { name: 'email', label: 'Atlassian account email', type: 'email', hint: 'Bitbucket signs in with this email and the token.' },
    { name: 'token', label: 'API token', type: 'password', hint: TOKEN_HINT },
    { name: 'workspace', label: 'Workspace', mono: true, hint: 'New repos go in this workspace.' },
    { name: 'projectKey', label: 'Project key', mono: true, optional: true, hint: 'New repos go in this Bitbucket project.' },
    ...COMMIT_FIELDS,
  ],
  nas: [
    { name: 'host', label: 'Host', mono: true, hint: 'A name or an IP address that ACC can reach.' },
    { name: 'user', label: 'SSH user', mono: true },
    { name: 'port', label: 'Port', type: 'number' },
    { name: 'basePath', label: 'Base path', mono: true, hint: 'The folder on the NAS that holds the bare repos.' },
    ...COMMIT_FIELDS,
  ],
  asana: [{ name: 'token', label: 'Personal access token', type: 'password', wide: true, hint: `ACC only reads Asana. ${TOKEN_HINT}` }],
};

export function emptyDraft(kind: AccountKind): AccountDraft {
  const d: AccountDraft = { label: '' };
  for (const f of ACCOUNT_FIELDS[kind]) d[f.name] = f.name === 'port' ? '22' : '';
  return d;
}

/** A value that ACC ships only to show a field's shape. It counts as empty (Phase 8 spec section 4.2, item 4). */
export function isPlaceholder(value: string): boolean {
  const v = value.trim().toLowerCase();
  return /^your[- ]/.test(v) || v === 'you@example.com';
}

const text = (v: unknown): string => {
  const s = v === null || v === undefined ? '' : String(v);
  return isPlaceholder(s) ? '' : s;
};

/** Fills the form from the private defaults file. Nothing is saved until Dave presses the save button. */
export function draftFromPrefill(p: AccountPrefill): AccountDraft {
  const d = emptyDraft(p.kind);
  d.label = p.label ?? '';
  for (const f of ACCOUNT_FIELDS[p.kind]) {
    // A token never comes from the file.
    if (f.name === 'token') continue;
    const v = text(p.fields[f.name]);
    if (v) d[f.name] = v;
  }
  return d;
}

export function draftFromAccount(a: AccountView): AccountDraft {
  const d = emptyDraft(a.kind);
  d.label = a.label ?? '';
  if (a.kind === 'github') d.login = a.identifier;
  if (isVcKind(a.kind)) {
    d.commitName = a.commitName ?? '';
    d.commitEmail = a.commitEmail ?? '';
  }
  if (a.kind === 'bitbucket' || a.kind === 'nas') {
    const s = (a.settings ?? {}) as Partial<BitbucketAccountSettings & NasAccountSettings>;
    for (const f of ACCOUNT_FIELDS[a.kind]) {
      const v = s[f.name as keyof typeof s];
      if (v !== undefined && v !== null) d[f.name] = String(v);
    }
  }
  return d;
}

const GITHUB_LOGIN = /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/i;
const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** Problems in the form, checked before a save. The server checks again. */
export function draftProblems(kind: AccountKind, d: AccountDraft, o: { editing: AccountView | null; accounts: AccountView[] }): Record<string, string> {
  const out: Record<string, string> = {};
  const label = (d.label ?? '').trim();
  if (label.length > LABEL_MAX) out.label = `Keep the label at ${LABEL_MAX} characters or fewer.`;
  else if (label) {
    const taken = o.accounts.find((a) => a.kind === kind && a.id !== o.editing?.id && a.label?.toLowerCase() === label.toLowerCase());
    if (taken) out.label = `Another ${KIND_NAMES[kind]} account already has the label ${taken.label}.`;
  }
  for (const f of ACCOUNT_FIELDS[kind]) {
    const v = (d[f.name] ?? '').trim();
    if (!v || isPlaceholder(v)) {
      const keeps = f.name === 'token' && o.editing !== null;
      if (!f.optional && !keeps) out[f.name] = `Enter the ${fieldNoun(f)}.`;
      continue;
    }
    if (f.type === 'email' && !EMAIL.test(v)) out[f.name] = 'Enter a full email address, such as name@example.com.';
    if (f.name === 'login' && !GITHUB_LOGIN.test(v)) out[f.name] = 'A GitHub login has only letters, digits, and single dashes.';
    if (f.name === 'port' && !(/^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 65535)) out[f.name] = 'Enter a port from 1 to 65535.';
    if (f.name === 'basePath' && !v.startsWith('/')) out[f.name] = 'Enter a full path that starts with a slash.';
    if ((f.name === 'host' || f.name === 'user' || f.name === 'workspace') && /\s/.test(v)) out[f.name] = `The ${fieldNoun(f)} can't hold a space.`;
  }
  return out;
}

/** The field's name inside a sentence. Names such as "GitHub login" and "API token" keep their capitals. */
function fieldNoun(f: AccountField): string {
  return /^(GitHub|Atlassian|API|SSH)/.test(f.label) ? f.label : f.label[0]!.toLowerCase() + f.label.slice(1);
}

export function toInput(kind: AccountKind, d: AccountDraft): AccountInput {
  const v = (k: string) => (d[k] ?? '').trim();
  const label = v('label') || null;
  const commit = { commitName: v('commitName'), commitEmail: v('commitEmail') };
  switch (kind) {
    case 'github':
      return { kind, label, login: v('login'), ...commit };
    case 'bitbucket':
      return { kind, label, email: v('email'), token: v('token'), workspace: v('workspace'), projectKey: v('projectKey') || null, ...commit };
    case 'nas':
      return { kind, label, host: v('host'), user: v('user'), port: Number(v('port')), basePath: v('basePath'), ...commit };
    default:
      return { kind: 'asana', label, token: v('token') };
  }
}

/** Only the fields that changed. An empty token keeps the saved one. */
export function toPatch(a: AccountView, d: AccountDraft): AccountPatch {
  const before = draftFromAccount(a);
  const patch: Record<string, unknown> = {};
  for (const k of Object.keys(before)) {
    const v = (d[k] ?? '').trim();
    if (v === before[k]) continue;
    if (k === 'token' && !v) continue;
    patch[k] = k === 'port' ? Number(v) : (k === 'label' || k === 'projectKey') && !v ? null : v;
  }
  return patch as AccountPatch;
}

// ---- The owner map (Phase 8 spec section 5.5) ---------------------------------------

export interface OwnerRow {
  owner: string;
  accountId: string;
}

export const ownerRows = (m: OwnerMap): OwnerRow[] => Object.entries(m).map(([owner, accountId]) => ({ owner, accountId }));

/** The map to save, or one sentence that says what to fix. A blank row is dropped. */
export function ownerMapFrom(rows: OwnerRow[]): { map: OwnerMap } | { problem: string } {
  const map: OwnerMap = {};
  const seen = new Set<string>();
  for (const r of rows) {
    const owner = r.owner.trim();
    if (!owner) continue;
    if (!r.accountId) return { problem: `Pick an account for the owner ${owner}.` };
    if (seen.has(owner.toLowerCase())) return { problem: `The owner ${owner} is listed twice. Keep one row.` };
    seen.add(owner.toLowerCase());
    map[owner] = r.accountId;
  }
  return { map };
}

// ---- Models -------------------------------------------------------------------------

const FIELD_NAME: Record<keyof ModelSettings, string> = {
  opus: 'Opus model ID',
  sonnet: 'Sonnet model ID',
  haiku: 'Haiku model ID',
  subagentModel: 'helper model',
  modelGuidance: 'model guidance',
};

/** One sentence for each saved change. */
export function modelChangeSentence(c: ModelSettingsChange): string {
  if (c.field === 'modelGuidance') {
    return c.after ? 'The lead agent now gets your model guidance.' : "The lead agent now gets ACC's default model guidance.";
  }
  if (c.field === 'subagentModel') return `Helpers now use ${helperModelName(c.after)} unless an agent names its own model.`;
  return `The ${FIELD_NAME[c.field]} is now ${c.after}. It was ${c.before}.`;
}

export function modelSaveMessage(changes: ModelSettingsChange[]): string {
  if (changes.length === 0) return 'Nothing changed.';
  return [...changes.map(modelChangeSentence), 'New sessions use these settings.'].join(' ');
}

/** The helper model's name for a sentence: an alias reads as its family. */
export function helperModelName(value: string): string {
  const v = value.trim().toLowerCase();
  if (v === 'opus' || v === 'sonnet' || v === 'haiku') return `${v[0]!.toUpperCase()}${v.slice(1)}`;
  return value.trim();
}

const MODEL_ID = /^[a-z0-9][a-z0-9._@-]{0,99}$/i;

/** Problems in the draft, checked in the browser before a save. The server checks again. */
export function modelDraftProblems(d: Pick<ModelSettings, 'opus' | 'sonnet' | 'haiku'> & { modelGuidance: string }): Partial<Record<keyof ModelSettings, string>> {
  const out: Partial<Record<keyof ModelSettings, string>> = {};
  for (const f of ['opus', 'sonnet', 'haiku'] as const) {
    const v = d[f].trim();
    if (!v) out[f] = 'Enter a model ID.';
    else if (!MODEL_ID.test(v)) out[f] = 'Use letters, digits, dots, hyphens, and @ only, with no spaces.';
    else if (['opus', 'sonnet', 'haiku'].includes(v.toLowerCase())) out[f] = 'Enter the full Vertex model ID, not the alias.';
  }
  if (d.modelGuidance.length > 4000) out.modelGuidance = 'Keep the guidance under 4,000 characters.';
  return out;
}

/** Only the fields that differ from the stored values, so a save reports real changes. */
export function modelChanges(stored: ModelSettings, draft: ModelSettings): Partial<ModelSettings> {
  const out: Partial<ModelSettings> = {};
  for (const k of Object.keys(stored) as (keyof ModelSettings)[]) {
    const v = draft[k].trim();
    if (v !== stored[k]) out[k] = v;
  }
  return out;
}
