// Checks a clone URL before ACC passes it to git (milestone M19).
//
// ACC accepts three forms only:
//   1. https://host/path
//   2. ssh://[user@]host[:port]/path
//   3. user@host:path, the short ssh form that GitHub and Bitbucket print.
// It refuses everything else. That covers file paths, file://, git://,
// http://, and every transport helper such as ext:: and fd::, which can run a
// command. A URL that starts with "-" would read as an option, so ACC refuses
// it too, and the clone command always puts "--" before the URL.
//
// ACC signs in to GitHub and Bitbucket with a token over https and holds no
// SSH key for them. It therefore turns every SSH address of those two hosts
// into the https URL of the same repo (Phase 8 spec section 2, item 16).
import type { CloneProvider } from '../../shared/add-project.js';
import { hostedKind } from '../accounts/remote.js';

export interface ParsedCloneUrl {
  /** The URL that ACC clones. Any user name in an https URL is removed, because ACC passes its own credentials. */
  url: string;
  scheme: 'https' | 'ssh';
  host: string;
  port: number | null;
  user: string | null;
  /** The path without a leading slash, such as "octo-home/demo.git". */
  path: string;
  /** The first path segment, which names the owner or workspace on GitHub and Bitbucket. */
  owner: string | null;
  /** The last path segment without ".git". */
  repoName: string;
  provider: CloneProvider;
  /** True when the input was an SSH address of GitHub or Bitbucket. */
  convertedFromSsh: boolean;
}

export type CloneUrlResult = { ok: true; parsed: ParsedCloneUrl } | { ok: false; problem: string };

const HOST = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const PATH = /^[A-Za-z0-9._~/-]+$/;
const USER = /^[A-Za-z0-9._-]{1,64}$/;
const SCP = /^([A-Za-z0-9._-]{1,64})@([A-Za-z0-9.-]{1,253}):(.+)$/;

/**
 * The SSH forms that name a repo by owner and name: ssh://[user@]host[:port]/path,
 * [user@]host:path, and the mix of both, ssh://[user@]host:path.
 */
const SSH_ADDRESS = /^(?:ssh:\/\/(?:[A-Za-z0-9._-]{1,64}@)?([A-Za-z0-9.-]{1,253})(?::\d{1,5}\/|[/:])|(?:[A-Za-z0-9._-]{1,64}@)?([A-Za-z0-9.-]{1,253}):(?!\/\/))(.+)$/i;

/** The https URL of a GitHub or Bitbucket SSH address, or null for any other input. The caller checks the result like any URL. */
function httpsOfSshAddress(raw: string): string | null {
  const m = SSH_ADDRESS.exec(raw);
  const kind = m && hostedKind((m[1] ?? m[2])!);
  if (!kind) return null;
  return `https://${kind === 'github' ? 'github.com' : 'bitbucket.org'}/${m[3]!.replace(/^\/+/, '')}`;
}

const fail = (problem: string): CloneUrlResult => ({ ok: false, problem });

export function providerOf(host: string, nasHosts: readonly string[]): CloneProvider {
  const h = host.toLowerCase();
  if (h === 'github.com' || h === 'www.github.com') return 'github';
  if (h === 'bitbucket.org' || h === 'www.bitbucket.org') return 'bitbucket';
  if (nasHosts.some((n) => n.toLowerCase() === h)) return 'nas';
  return 'other';
}

function checkPath(rawPath: string): string | null {
  const p = rawPath.replace(/^\/+/, '');
  if (!p || !PATH.test(p)) return null;
  const parts = p.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.some((s) => s.startsWith('-') || s === '..' || s === '.')) return null;
  return p;
}

export function parseCloneUrl(input: string, opts: { nasHosts: readonly string[] }): CloneUrlResult {
  const typed = input.trim();
  const https = httpsOfSshAddress(typed);
  const raw = https ?? typed;
  if (!raw) return fail('Type the clone URL.');
  if (raw.length > 500) return fail('The URL is longer than 500 characters.');
  if (/[\s\p{C}]/u.test(raw)) return fail('The URL has a space or a control character in it.');
  if (raw.startsWith('-')) return fail('The URL starts with "-", so git would read it as an option. ACC refuses it.');
  if (raw.includes('::')) return fail('ACC refuses git transport helpers such as ext::, because they can run commands.');
  // new URL() would quietly resolve "..", so ACC refuses dot segments before it parses.
  if (/(^|[/:])\.\.?(\/|$)/.test(raw)) return fail('The URL may not hold "." or ".." as a path part.');

  let scheme: 'https' | 'ssh';
  let host: string;
  let port: number | null = null;
  let user: string | null = null;
  let path: string | null;
  let url: string;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return fail('ACC could not read the URL.');
    }
    const proto = u.protocol.toLowerCase();
    if (proto !== 'https:' && proto !== 'ssh:') return fail('ACC accepts only https:// and ssh:// URLs, or the git@host:path form.');
    if (u.password) return fail('The URL holds a password or a token. Remove it, because ACC passes its own credentials.');
    if (u.search || u.hash) return fail('The URL may not hold a query or a fragment.');
    scheme = proto === 'https:' ? 'https' : 'ssh';
    host = u.hostname.toLowerCase();
    if (u.port) port = Number(u.port);
    if (u.username) {
      if (!USER.test(decodeURIComponent(u.username))) return fail('The user name in the URL is not valid.');
      user = decodeURIComponent(u.username);
    }
    path = checkPath(decodeURIComponent(u.pathname));
    if (!path) return fail('The path in the URL may hold only letters, digits, ".", "_", "~", "-", and "/". No part may start with "-".');
    if (!HOST.test(host)) return fail('The host name in the URL is not valid.');
    // An https URL drops its user name, because ACC passes its own credentials.
    url = scheme === 'https' ? `https://${host}${port ? `:${port}` : ''}/${path}` : `ssh://${user ? `${user}@` : ''}${host}${port ? `:${port}` : ''}/${path}`;
  } else {
    const m = SCP.exec(raw);
    if (!m) return fail('ACC accepts only https:// and ssh:// URLs, or the git@host:path form.');
    scheme = 'ssh';
    user = m[1]!;
    host = m[2]!.toLowerCase();
    if (!HOST.test(host)) return fail('The host name in the URL is not valid.');
    path = checkPath(m[3]!);
    if (!path) return fail('The path in the URL may hold only letters, digits, ".", "_", "~", "-", and "/". No part may start with "-".');
    url = `${user}@${host}:${m[3]!.startsWith('/') ? '/' : ''}${path}`;
  }

  const parts = path.split('/').filter(Boolean);
  const repoName = parts[parts.length - 1]!.replace(/\.git$/i, '');
  if (!repoName) return fail('The URL does not name a repo.');
  const provider = providerOf(host, opts.nasHosts);
  return {
    ok: true,
    parsed: { url, scheme, host, port, user, path, owner: parts.length > 1 ? parts[0]! : null, repoName, provider, convertedFromSsh: https !== null },
  };
}

/** A folder name for the clone, made from the repo name. */
export function cloneFolderName(repoName: string): string {
  const name = repoName.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  return name || 'project';
}
