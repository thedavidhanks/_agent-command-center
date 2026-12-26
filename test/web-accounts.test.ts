// Pure logic of the accounts (Phase 8) and the model settings (M18) in src/web/lib/accounts-logic.ts.
import { describe, expect, it } from 'vitest';
import type { AccountView } from '../src/shared/account-model.js';
import type { ModelSettings } from '../src/shared/accounts.js';
import {
  accountName,
  accountNameById,
  accountReady,
  accountTag,
  ANY_REMOTE,
  draftFromAccount,
  draftFromPrefill,
  draftProblems,
  emptyDraft,
  fitVcAccount,
  groupAccounts,
  helperModelName,
  isPlaceholder,
  modelChanges,
  modelDraftProblems,
  modelSaveMessage,
  ownerMapFrom,
  remoteKindOf,
  toInput,
  toPatch,
  usedByText,
  vcStepBlocked,
  vcChoices,
  vcPickerHint,
} from '../src/web/lib/accounts-logic.js';

const AT = '2026-12-25T09:30:00.000Z';
const acct = (over: Partial<AccountView> & Pick<AccountView, 'id' | 'kind' | 'identifier'>): AccountView => ({
  label: null,
  displayName: over.label ?? over.identifier,
  commitName: 'Test Person',
  commitEmail: 'person@example.invalid',
  settings: null,
  secretConfigured: true,
  readyToCheck: true,
  canCopyLogin: true,
  lastCheck: { ok: true, at: AT, message: 'It works.' },
  projects: [],
  createdAt: AT,
  ...over,
});
const personal = acct({ id: 'g1', kind: 'github', identifier: 'octo-home', label: 'Personal' });
const volunteer = acct({ id: 'g2', kind: 'github', identifier: 'octo-club', label: 'Volunteer' });
const bitbucket = acct({ id: 'b1', kind: 'bitbucket', identifier: 'octo-bb', settings: { email: 'a@example.invalid', workspace: 'team', projectKey: 'KEY' } });
const nas = acct({ id: 'n1', kind: 'nas', identifier: 'u@nas.example.invalid:22', settings: { host: 'nas.example.invalid', user: 'u', port: 22, basePath: '/git' } });
const asana = acct({ id: 'a1', kind: 'asana', identifier: '1001', settings: { workspaceGid: '1001', workspaceName: 'Example' }, displayName: 'Example' });
const all = [volunteer, asana, nas, bitbucket, personal];

const STORED: ModelSettings = { opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-4-5', subagentModel: 'sonnet', modelGuidance: '' };

describe('account names and states', () => {
  it('shows the kind next to the display name', () => {
    expect(accountName(volunteer)).toBe('Volunteer (GitHub)');
    expect(accountNameById(all, 'n1')).toBe('u@nas.example.invalid:22 (NAS)');
    expect(accountNameById(all, null)).toBeNull();
    expect(accountNameById(all, 'gone')).toBeNull();
  });

  it('names every state in words', () => {
    expect(accountTag(personal)).toEqual({ text: 'check passed', tone: 'ok' });
    expect(accountTag({ ...personal, lastCheck: null }).text).toBe('not checked');
    expect(accountTag({ ...personal, lastCheck: { ok: false, at: AT, message: 'x' } })).toEqual({ text: 'check failed', tone: 'danger' });
    expect(accountTag({ ...personal, secretConfigured: false }).text).toBe('needs a sign-in');
    expect(accountTag({ ...nas, secretConfigured: false }).text).toBe('needs a key');
    expect(accountTag({ ...nas, readyToCheck: false }).text).toBe('needs a trusted host key');
    const noSpace = { ...asana, settings: { workspaceGid: null, workspaceName: null } };
    expect(accountTag(noSpace).text).toBe('needs a workspace');
    expect(accountReady(noSpace)).toBe(false);
    expect(accountReady(asana)).toBe(true);
  });

  it('groups by kind and sorts by name', () => {
    expect(groupAccounts(all).map((g) => [g.kind, g.accounts.map((a) => a.id)])).toEqual([
      ['github', ['g1', 'g2']],
      ['bitbucket', ['b1']],
      ['nas', ['n1']],
      ['asana', ['a1']],
    ]);
    expect(usedByText(personal)).toBe('No project uses it');
  });

  it('names the next step of the version control step', () => {
    const open = { ...personal, readyToCheck: false, lastCheck: null };
    expect(vcStepBlocked([])).toMatch(/^Add an account/);
    expect(vcStepBlocked([open])).toBe(`Sign in to ${personal.displayName} before you can go on.`);
    expect(vcStepBlocked([{ ...nas, readyToCheck: false, lastCheck: null }])).toMatch(/^Finish the steps for/);
    expect(vcStepBlocked([open, { ...open, id: 'other' }])).toMatch(/^Finish one of these/);
    expect(vcStepBlocked([{ ...personal, lastCheck: null }])).toMatch(/must pass its check/);
    expect(vcStepBlocked([open, { ...personal, lastCheck: { ok: true, at: '', message: '' } }])).toBeNull();
    expect(usedByText({ projects: [{ id: 1, name: 'x' }] })).toBe('Used by 1 project');
  });
});

describe('the account pickers', () => {
  const github = { kind: 'github', supported: true } as const;

  it('lists only the kind that the remote needs, and never an Asana account', () => {
    expect(vcChoices(all, github).map((a) => a.id)).toEqual(['g1', 'g2']);
    expect(vcChoices(all, ANY_REMOTE).map((a) => a.id)).toEqual(['g1', 'g2', 'b1', 'n1']);
    // A host that ACC doesn't know takes any account, like a folder without a remote.
    expect(vcChoices(all, { kind: null, supported: false }).map((a) => a.id)).toEqual(['g1', 'g2', 'b1', 'n1']);
    expect(vcPickerHint({ kind: null, supported: false }, 4)).toContain('any account fits');
    expect(vcPickerHint({ kind: 'bitbucket', supported: true }, 0)).toContain('ACC has none yet');
  });

  it('takes the suggestion until Dave picks, and keeps his pick while it fits', () => {
    const base = { suggested: 'g2', remote: github, accounts: all };
    expect(fitVcAccount({ ...base, current: null, touched: false })).toBe('g2');
    expect(fitVcAccount({ ...base, current: null, touched: true })).toBeNull();
    expect(fitVcAccount({ ...base, current: 'g1', touched: true })).toBe('g1');
    expect(fitVcAccount({ ...base, current: 'b1', touched: true })).toBe('g2');
    expect(fitVcAccount({ ...base, current: 'b1', touched: true, suggested: null })).toBeNull();
    expect(fitVcAccount({ ...base, current: null, touched: false, suggested: 'b1' })).toBeNull();
  });

  it('reads the kind of a remote URL', () => {
    expect(remoteKindOf('https://github.com/o/r.git', all).kind).toBe('github');
    expect(remoteKindOf('git@github.com:o/r.git', all).kind).toBe('github');
    expect(remoteKindOf('https://me@bitbucket.org/o/r.git', all).kind).toBe('bitbucket');
    expect(remoteKindOf('ssh://u@nas.example.invalid:22/git/r.git', all).kind).toBe('nas');
    expect(remoteKindOf('ssh://u@other.example.invalid/git/r.git', all)).toEqual({ kind: null, supported: false });
    expect(remoteKindOf('https://github.com.example.invalid/o/r', all)).toEqual({ kind: null, supported: false });
    expect(remoteKindOf(null, all)).toEqual(ANY_REMOTE);
  });
});

describe('the account form', () => {
  const none = { editing: null, accounts: all };

  it('counts a ship-time placeholder as empty', () => {
    expect(['your-gcp-project', 'your-personal-login', 'Your Name', 'you@example.com'].every(isPlaceholder)).toBe(true);
    expect(isPlaceholder('yourself-dev')).toBe(false);
    const d = draftFromPrefill({ key: 'k', kind: 'github', label: 'Work', fields: { login: 'octo-office', commitName: 'Your Name', commitEmail: null } });
    expect(d).toEqual({ label: 'Work', login: 'octo-office', commitName: '', commitEmail: '' });
    expect(Object.keys(draftProblems('github', d, none))).toEqual(['commitName', 'commitEmail']);
  });

  it('never takes a token from the private defaults file', () => {
    expect(draftFromPrefill({ key: 'k', kind: 'asana', label: null, fields: { token: 'x' } }).token).toBe('');
  });

  it('checks the label per kind and ignores case', () => {
    const d = { ...draftFromAccount(volunteer), label: 'personal' };
    expect(draftProblems('github', d, { editing: volunteer, accounts: all }).label).toContain('already has the label Personal');
    expect(draftProblems('github', { ...d, label: 'VOLUNTEER' }, { editing: volunteer, accounts: all })).toEqual({});
    expect(draftProblems('github', { ...d, label: 'x'.repeat(41) }, none).label).toContain('40 characters');
    expect(draftProblems('nas', { ...draftFromAccount(nas), label: 'Personal' }, none)).toEqual({});
  });

  it('checks the port, the path, and the login', () => {
    const d = { ...draftFromAccount(nas), port: '70000', basePath: 'git' };
    expect(Object.keys(draftProblems('nas', d, none))).toEqual(['port', 'basePath']);
    expect(draftProblems('github', { ...draftFromAccount(personal), login: '-bad-' }, none).login).toBeDefined();
  });

  it('builds the create body with trimmed values and a numeric port', () => {
    expect(emptyDraft('nas').port).toBe('22');
    const d = { label: ' ', host: ' h ', user: 'u', port: '22', basePath: '/g', commitName: 'N', commitEmail: 'e@x' };
    expect(toInput('nas', d)).toEqual({ kind: 'nas', label: null, host: 'h', user: 'u', port: 22, basePath: '/g', commitName: 'N', commitEmail: 'e@x' });
    expect(toInput('asana', { label: 'Work', token: ' t ' })).toEqual({ kind: 'asana', label: 'Work', token: 't' });
  });

  it('sends only what changed, clears a label with null, and keeps the token when its field is empty', () => {
    const d = draftFromAccount(bitbucket);
    expect(d.token).toBe('');
    expect(toPatch(bitbucket, d)).toEqual({});
    expect(draftProblems('bitbucket', d, { editing: bitbucket, accounts: all })).toEqual({});
    expect(toPatch(bitbucket, { ...d, token: 'new', projectKey: '' })).toEqual({ token: 'new', projectKey: null });
    expect(toPatch(volunteer, { ...draftFromAccount(volunteer), label: '' })).toEqual({ label: null });
  });
});

describe('the owner map', () => {
  it('drops blank rows and refuses a duplicate or a missing account', () => {
    expect(ownerMapFrom([{ owner: ' octo ', accountId: 'g1' }, { owner: '', accountId: 'g1' }])).toEqual({ map: { octo: 'g1' } });
    expect(ownerMapFrom([{ owner: 'octo', accountId: '' }])).toEqual({ problem: 'Pick an account for the owner octo.' });
    expect(ownerMapFrom([{ owner: 'octo', accountId: 'g1' }, { owner: 'Octo', accountId: 'g2' }])).toHaveProperty('problem');
  });
});

describe('model settings logic', () => {
  it('sends only changed fields', () => {
    expect(modelChanges(STORED, { ...STORED, opus: ' claude-opus-6-0 ', modelGuidance: ' ' })).toEqual({ opus: 'claude-opus-6-0' });
  });

  it('checks the draft like the server', () => {
    expect(modelDraftProblems({ ...STORED, opus: 'claude opus', sonnet: '', haiku: 'haiku' })).toEqual({
      opus: 'Use letters, digits, dots, hyphens, and @ only, with no spaces.',
      sonnet: 'Enter a model ID.',
      haiku: 'Enter the full Vertex model ID, not the alias.',
    });
    expect(modelDraftProblems(STORED)).toEqual({});
  });

  it('reports each change in a sentence and says that new sessions use them', () => {
    expect(modelSaveMessage([])).toBe('Nothing changed.');
    expect(
      modelSaveMessage([
        { field: 'opus', before: 'claude-opus-5-5', after: 'claude-opus-6-0' },
        { field: 'subagentModel', before: 'sonnet', after: 'haiku' },
        { field: 'modelGuidance', before: 'x', after: '' },
      ]),
    ).toBe(
      "The Opus model ID is now claude-opus-6-0. It was claude-opus-5-5. Helpers now use Haiku unless an agent names its own model. The lead agent now gets ACC's default model guidance. New sessions use these settings.",
    );
    expect(helperModelName('claude-haiku-4-5')).toBe('claude-haiku-4-5');
  });
});
