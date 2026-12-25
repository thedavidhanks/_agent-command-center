// Which account a git remote needs (Phase 8 spec sections 5.4 and 5.5).
import { KIND_NAMES, type OwnerMap, type RemoteKind } from '../../shared/account-model.js';
import { displayNameOf, type VcAccount } from './store.js';

/** The host of a git remote in lowercase, or null for a local path. */
export function remoteHost(remote: string): string | null {
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/@]*@)?(\[[^\]]+\]|[^/:]+)/i.exec(remote.trim());
  if (url) return /^file:/i.test(remote.trim()) ? null : url[1]!.toLowerCase();
  const scp = /^(?:[^@/\s:]+@)?([^/\s:]+):(?!\/\/)/.exec(remote.trim());
  return scp ? scp[1]!.toLowerCase() : null;
}

/** An SSH config alias such as "github.com-work" counts as its real host. */
const isHost = (host: string, names: string[]) => names.some((n) => host === n || (host.startsWith(`${n}-`) && !host.slice(n.length).includes('.')));

/** The kind of account that a remote needs. A project without a remote takes any account. */
export function remoteKind(remote: string | null, nasHosts: readonly string[]): RemoteKind {
  if (!remote) return { kind: null, supported: true };
  const host = remoteHost(remote);
  if (host && isHost(host, ['github.com', 'www.github.com', 'ssh.github.com'])) return { kind: 'github', supported: true };
  if (host && isHost(host, ['bitbucket.org', 'www.bitbucket.org', 'altssh.bitbucket.org'])) return { kind: 'bitbucket', supported: true };
  if (host && nasHosts.some((h) => h.toLowerCase() === host)) return { kind: 'nas', supported: true };
  return { kind: null, supported: false };
}

/** The owner part of a GitHub or Bitbucket remote in lowercase, or null. */
export function remoteOwner(remote: string | null): string | null {
  const kind = remoteKind(remote, []).kind;
  if (!remote || !kind) return null;
  const path = remote.trim().replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*\//i, '').replace(/^[^/]*:\/?/, '');
  const owner = path.split('/')[0];
  return owner && path.includes('/') ? owner.toLowerCase() : null;
}

/**
 * Why a project with this remote can't use the account, or null when it can
 * (Phase 8 spec section 5.4, item 2). "None" always fits.
 */
export function accountMismatch(account: VcAccount | null, remote: string | null, nasHosts: readonly string[]): string | null {
  if (!account) return null;
  const need = remoteKind(remote, nasHosts);
  if (!need.supported) {
    return 'The remote of this project is not on GitHub, on Bitbucket, or on the host of a NAS account, so only "None" fits as its version control account.';
  }
  if (need.kind && need.kind !== account.kind) {
    return `The remote of this project is on ${KIND_NAMES[need.kind]}, so it needs a ${KIND_NAMES[need.kind]} account. The account "${displayNameOf(account)}" is a ${KIND_NAMES[account.kind]} account.`;
  }
  if (account.kind === 'nas' && remote && remoteHost(remote) !== account.settings.host.toLowerCase()) {
    return `The remote of this project is on ${remoteHost(remote)}, and the NAS account "${displayNameOf(account)}" is for ${account.settings.host}. Pick the NAS account for the remote's host.`;
  }
  return null;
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
