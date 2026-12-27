// Which account a git remote needs (Phase 8 spec sections 5.4 and 5.5).
import { KIND_NAMES, type OwnerMap, type RemoteKind } from '../../shared/account-model.js';
import { displayNameOf, isVcAccount, type StoredAccount, type VcAccount } from './store.js';

/** The host of a git remote in lowercase, or null for a local path. */
export function remoteHost(remote: string): string | null {
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?(\[[^\]]+\]|[^/:]+)/i.exec(remote.trim());
  if (url) return /^file:/i.test(remote.trim()) ? null : url[1]!.toLowerCase();
  const scp = /^(?:[^@/\s:]+@)?([^/\s:]+):(?!\/\/)/.exec(remote.trim());
  return scp ? scp[1]!.toLowerCase() : null;
}

/** An SSH config alias such as "github.com-work" counts as its real host. */
const isHost = (host: string, names: string[]) => names.some((n) => host === n || (host.startsWith(`${n}-`) && !host.slice(n.length).includes('.')));

/** The hosted git service behind a host name, or null. GitHub and Bitbucket each answer SSH on extra host names. */
export function hostedKind(host: string): 'github' | 'bitbucket' | null {
  const h = host.toLowerCase();
  if (isHost(h, ['github.com', 'www.github.com', 'ssh.github.com'])) return 'github';
  if (isHost(h, ['bitbucket.org', 'www.bitbucket.org', 'ssh.bitbucket.org', 'altssh.bitbucket.org'])) return 'bitbucket';
  return null;
}

/** The kind of account that a remote needs. A project without a remote takes any account. */
export function remoteKind(remote: string | null, nasHosts: readonly string[]): RemoteKind {
  if (!remote) return { kind: null, supported: true };
  const host = remoteHost(remote);
  const hosted = host && hostedKind(host);
  if (hosted) return { kind: hosted, supported: true };
  if (host && nasHosts.some((h) => h.toLowerCase() === host)) return { kind: 'nas', supported: true };
  return { kind: null, supported: false };
}

/** The owner part of a GitHub or Bitbucket remote as written, or null. */
export function remoteOwnerText(remote: string | null): string | null {
  const kind = remoteKind(remote, []).kind;
  if (!remote || !kind) return null;
  // After the host comes ":port/", "/", or the ":" of a mixed form such as ssh://ssh.bitbucket.org:owner/repo.
  const path = remote.trim().replace(/^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?[^/:]+(?::\d+(?=\/))?[/:]/i, '').replace(/^[^/]*:\/?/, '');
  const owner = path.split('/')[0];
  return owner && path.includes('/') ? owner : null;
}

/** The owner part of a GitHub or Bitbucket remote in lowercase, or null. */
export function remoteOwner(remote: string | null): string | null {
  return remoteOwnerText(remote)?.toLowerCase() ?? null;
}

/**
 * Why a project with this remote can't use the account, or null when it can
 * (Phase 8 spec section 5.4, item 2). "None" always fits. A remote on a host
 * that ACC doesn't know takes any account, like a folder without a remote.
 */
export function accountMismatch(account: VcAccount | null, remote: string | null, nasHosts: readonly string[]): string | null {
  if (!account) return null;
  const need = remoteKind(remote, nasHosts);
  if (!need.supported) return null;
  if (need.kind && need.kind !== account.kind) {
    return `The remote of this project is on ${KIND_NAMES[need.kind]}, so it needs a ${KIND_NAMES[need.kind]} account. The account "${displayNameOf(account)}" is a ${KIND_NAMES[account.kind]} account.`;
  }
  if (account.kind === 'nas' && remote && remoteHost(remote) !== account.settings.host.toLowerCase()) {
    return `The remote of this project is on ${remoteHost(remote)}, and the NAS account "${displayNameOf(account)}" is for ${account.settings.host}. Pick the NAS account for the remote's host.`;
  }
  return null;
}

/**
 * Why a project's own account no longer fits its remote, or null when it does.
 * The remote can change outside ACC. The project then gets no login, no
 * volume, and no commit identity from that account.
 */
export function accountProblem(project: { vcAccountId: string | null; gitRemote: string | null }, accounts: readonly StoredAccount[]): string | null {
  const account = accounts.find((a) => a.id === project.vcAccountId);
  if (!account || !isVcAccount(account)) return null;
  const nasHosts = accounts.flatMap((a) => (a.kind === 'nas' ? [a.settings.host] : []));
  const mismatch = accountMismatch(account, project.gitRemote, nasHosts);
  return mismatch && `${mismatch} Until you pick another account in the project's settings, its agents get no login and no commit identity.`;
}

/**
 * The account that ACC suggests for a remote, or null. The owner map wins, then
 * an account whose own login, workspace, or host matches, then the only
 * Bitbucket account.
 */
export function suggestAccount(remote: string | null, accounts: readonly VcAccount[], ownerMap: OwnerMap): VcAccount | null {
  if (!remote) return null;
  const nasHosts = accounts.flatMap((a) => (a.kind === 'nas' ? [a.settings.host] : []));
  const fits = accounts.filter((a) => remoteKind(remote, nasHosts).kind && !accountMismatch(a, remote, nasHosts));
  const owner = remoteOwner(remote);
  const mapped = Object.entries(ownerMap).find(([o]) => o.toLowerCase() === owner)?.[1];
  const matches = (a: VcAccount) =>
    a.kind === 'nas' || (a.kind === 'github' && a.identifier.toLowerCase() === owner) || (a.kind === 'bitbucket' && a.settings.workspace.toLowerCase() === owner);
  return fits.find((a) => a.id === mapped) ?? fits.find(matches) ?? (fits.length === 1 && fits[0]!.kind === 'bitbucket' ? fits[0]! : null);
}
