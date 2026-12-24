// Identities and the owner map on the Settings page (milestone M23, spec
// section 12, items 70 and 73, and section 6.10, item 2).
//
// The repo ships only placeholders for accounts.identities and
// accounts.ownerMap (settings.ts). A private defaults file can suggest real
// values at startup, but until now nothing let Dave save real values on a
// running instance, so a value he saved could never actually win over the
// file as the docs claim. This module is that save path.
import type { IdentitySettingsView, PlaceholderWarnings } from '../../shared/accounts.js';
import type { FieldChange } from '../../shared/creation.js';
import { InvalidInputError, UnavailableError } from '../git/errors.js';
import type { ProjectsStore } from '../projects-store.js';
import { isPlaceholderLogin, type Settings } from '../settings.js';
import { GITHUB_LOGIN } from './gh-volumes.js';

const NAME = /^[^\x00-\x1f\x7f]{1,100}$/;
const EMAIL = /^[^\s@\x00-\x1f]+@[^\s@\x00-\x1f]+\.[^\s@\x00-\x1f]+$/;
const OWNER = /^[A-Za-z0-9._-]{1,100}$/;

export interface IdentityPatch {
  login?: string;
  name?: string;
  email?: string;
}

/** Checks one account's identity patch. Throws InvalidInputError with one sentence per problem. */
export function validateIdentityPatch(account: 'personal' | 'work', patch: IdentityPatch): { login?: string; name?: string; email?: string } {
  const out: { login?: string; name?: string; email?: string } = {};
  const problems: string[] = [];
  if (patch.login !== undefined) {
    const v = patch.login.trim();
    if (!GITHUB_LOGIN.test(v)) problems.push(`The ${account} GitHub login must be a valid GitHub login.`);
    else out.login = v;
  }
  if (patch.name !== undefined) {
    const v = patch.name.trim();
    if (!NAME.test(v)) problems.push(`The ${account} commit name must be 1 to 100 characters with no control characters.`);
    else out.name = v;
  }
  if (patch.email !== undefined) {
    const v = patch.email.trim();
    if (v.length > 200 || !EMAIL.test(v)) problems.push(`The ${account} commit email must look like an email address.`);
    else out.email = v;
  }
  if (problems.length) throw new InvalidInputError(problems.join(' '));
  return out;
}

export function identitySettingsView(settings: Settings): IdentitySettingsView {
  const identities = settings.get('accounts.identities');
  const ownerMap = settings.get('accounts.ownerMap');
  const placeholders = settings.placeholderStatus();
  return {
    identities,
    ownerMap,
    placeholders: { personal: placeholders.personalIdentity, work: placeholders.workIdentity },
  };
}

/** Saves a patch to one account's identity. Returns the new view and one change entry per changed field. */
export function updateIdentity(settings: Settings, account: 'personal' | 'work', patch: IdentityPatch): IdentitySettingsView & { changes: FieldChange[] } {
  const clean = validateIdentityPatch(account, patch);
  const before = settings.get('accounts.identities');
  const after = { ...before, [account]: { ...before[account], ...clean } };
  const changes: FieldChange[] = [];
  for (const field of ['login', 'name', 'email'] as const) {
    if (before[account][field] !== after[account][field]) {
      changes.push({ field: `${account}.${field}`, before: before[account][field], after: after[account][field] });
    }
  }
  if (changes.length) settings.set('accounts.identities', after);
  return { ...identitySettingsView(settings), changes };
}

/**
 * Saves the whole owner map, replacing it. Each key is a GitHub or Bitbucket
 * owner name; each value is the account it implies (spec section 6.10, item 2).
 */
export function updateOwnerMap(settings: Settings, patch: Record<string, 'personal' | 'work'>): IdentitySettingsView {
  const out: Record<string, 'personal' | 'work'> = {};
  const problems: string[] = [];
  for (const [owner, account] of Object.entries(patch)) {
    const key = owner.trim();
    if (!OWNER.test(key)) {
      problems.push(`The owner "${owner}" may hold only letters, digits, ".", "_", and "-".`);
      continue;
    }
    if (account !== 'personal' && account !== 'work') {
      problems.push(`The account for "${owner}" must be personal or work.`);
      continue;
    }
    out[key.toLowerCase()] = account;
  }
  if (problems.length) throw new InvalidInputError(problems.join(' '));
  settings.set('accounts.ownerMap', out);
  return identitySettingsView(settings);
}

/**
 * What Settings and Home warn Dave about (milestone M23, upgrade safety). An
 * instance that upgraded from before this milestone, and never visited
 * Settings' new Accounts section or made a private defaults file, now runs on
 * placeholders without Dave noticing, which would silently break GitHub
 * logins, the NAS, and Vertex. The NAS line only shows when some project
 * actually uses a NAS (ssh://) remote.
 */
export function placeholderWarnings(settings: Settings, store: Pick<ProjectsStore, 'list'>): PlaceholderWarnings {
  const status = settings.placeholderStatus();
  const nasInUse = store.list({ includeMissing: true }).some((p) => (p.gitRemote ?? '').startsWith('ssh://'));
  const messages: string[] = [];
  if (status.personalIdentity) messages.push('The personal account still has the placeholder GitHub login, name, and email.');
  if (status.workIdentity) messages.push('The work account still has the placeholder GitHub login, name, and email.');
  if (nasInUse && status.nasHost) messages.push('The NAS host is still the placeholder your-nas-host.');
  if (nasInUse && status.nasUser) messages.push('The NAS SSH user is still the placeholder your-nas-user.');
  if (status.vertexProjectId) messages.push('The Vertex project ID is still the placeholder your-gcp-project. Set it on the Settings page, under Model provider.');
  return {
    ...status,
    nasInUse,
    messages,
    hasWarning: messages.length > 0,
  };
}

/**
 * Refuses a real action rather than letting it run with a fake login (spec
 * section 12, item 70, upgrade safety). Every caller that is about to hand a
 * GitHub login to `gh` or to an API call should call this first.
 */
export function requireRealLogin(login: string, account: 'personal' | 'work', action: string): void {
  if (!isPlaceholderLogin(login)) return;
  throw new UnavailableError(
    `${action} needs the real ${account} GitHub login, not the placeholder "${login}". Set it on the Settings page, under Accounts, or in the private defaults file.`,
  );
}
