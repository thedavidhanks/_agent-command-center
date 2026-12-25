// The capability check for repo dev containers (spec section 6.4, "A project
// with both kinds of container", item 3, plus item 8 and "Nested projects").
//
// This module is pure. The runtime manager gathers the facts, and
// evaluateCapability turns them into items with pass, warn, or fail.
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { CapabilityItem, CapabilityResult, CheckStatus } from '../../shared/runtime.js';
import { displayNameOf, type VcAccount } from '../accounts/store.js';
import { VSCODE_HOME, type VolumeNames } from './constants.js';
import type { Definition } from './definitions.js';
import { hostRelative } from './devcontainer.js';
import type { MountInfo } from './docker.js';
import type { ProbeFacts } from './probe.js';

export interface CapabilityFacts {
  containerName: string;
  remoteUser: string;
  probe: ProbeFacts;
  mounts: MountInfo[];
  env: Record<string, string>;
  /** The project's version-control account, or null for none (Phase 8 spec section 5.4). */
  account: VcAccount | null;
  volumes: VolumeNames;
  /** The login volumes of every GitHub and Bitbucket account. */
  loginVolumes: string[];
  /** The project's ACC definition, when it has one or Dave picked a template. */
  accDefinition: Pick<Definition, 'template' | 'addons' | 'mounts'> | null;
  /** The global CLAUDE.md inside the container, or null when it has none. */
  containerClaudeMd: string | null;
  /** The host's global CLAUDE.md, or null when ACC can't read it. */
  hostClaudeMd: string | null;
  /** Workspace-relative paths of other projects that the container can read. */
  exposedProjects: string[];
  checkedAt?: string;
}

function item(id: CapabilityItem['id'], title: string, status: CheckStatus, reason: string): CapabilityItem {
  return { id, title, status, reason };
}

/** The mount whose destination is exactly `target`, if any. */
function mountAt(mounts: MountInfo[], target: string): MountInfo | undefined {
  const t = path.posix.normalize(target).replace(/\/+$/, '');
  return mounts.find((m) => path.posix.normalize(m.destination).replace(/\/+$/, '') === t);
}

function describeMount(m: MountInfo): string {
  return m.type === 'volume' ? `the volume "${m.name ?? m.source}"` : `a ${m.type} mount of ${m.source}`;
}

function sha(s: string): string {
  return createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex');
}

export function evaluateCapability(f: CapabilityFacts): CapabilityResult {
  const items: CapabilityItem[] = [];
  const home = f.probe.home || `/home/${f.remoteUser}`;

  // 1. Linux on x64 or arm64, so a matching Claude binary exists (spec 6.6).
  if (f.probe.arch) {
    items.push(item('platform', 'Linux on x64 or arm64', 'pass', `The container runs Linux on ${f.probe.arch} with ${f.probe.libc}.`));
  } else {
    items.push(
      item('platform', 'Linux on x64 or arm64', 'fail', `The container reports the machine "${f.probe.machine || 'unknown'}". ACC has Claude binaries only for x64 and arm64.`),
    );
  }

  // 2. claude-code-config at ~/.claude, and the home must be /home/vscode.
  {
    const title = 'Shared Claude settings and a /home/vscode home';
    const configDir = f.env.CLAUDE_CONFIG_DIR || `${home}/.claude`;
    const m = mountAt(f.mounts, configDir) ?? mountAt(f.mounts, `${home}/.claude`);
    if (home !== VSCODE_HOME) {
      items.push(
        item(
          'claude-config',
          title,
          'fail',
          `The remote user "${f.remoteUser}" has the home folder ${home}. The shared Claude volume stores plugin paths under ${VSCODE_HOME}, so plugins and skills would break.`,
        ),
      );
    } else if (!m) {
      items.push(item('claude-config', title, 'fail', `Nothing is mounted at ${configDir}. The agent would not have Dave's plugins, skills, agents, or Claude settings.`));
    } else if (m.type === 'volume' && m.name === f.volumes.claudeConfig) {
      items.push(item('claude-config', title, 'pass', `The container mounts "${f.volumes.claudeConfig}" at ${m.destination}.`));
    } else {
      items.push(
        item(
          'claude-config',
          title,
          'fail',
          `The container mounts ${describeMount(m)} at ${m.destination} instead of "${f.volumes.claudeConfig}". The agent would not have Dave's shared plugins, skills, and settings.`,
        ),
      );
    }
  }

  // 3. gcloud-config, so Vertex sign-in works.
  {
    const title = 'gcloud login for Vertex';
    const target = f.env.CLOUDSDK_CONFIG || `${home}/.config/gcloud`;
    const m = mountAt(f.mounts, target);
    if (!m) {
      items.push(item('gcloud', title, 'fail', `Nothing is mounted at ${target}, so Claude can't sign in to Vertex.`));
    } else if (m.type === 'volume' && m.name === f.volumes.gcloud) {
      items.push(item('gcloud', title, 'pass', `The container mounts "${f.volumes.gcloud}" at ${target}.`));
    } else {
      items.push(
        item(
          'gcloud',
          title,
          'warn',
          `The container mounts ${describeMount(m)} at ${target} instead of "${f.volumes.gcloud}". Its gcloud login is separate, so Dave may need to sign in there too.`,
        ),
      );
    }
  }

  // 4. The GitHub CLI and a login volume that holds the project's account.
  {
    const title = 'GitHub CLI and the right GitHub login';
    const target = f.env.GH_CONFIG_DIR || `${home}/.config/gh`;
    const m = mountAt(f.mounts, target);
    const sharedMounted = m?.type === 'volume' && m.name === f.volumes.ghShared;
    const logins = Object.keys(f.probe.ghLogins).filter((l) => f.probe.ghLogins[l]);
    const own = f.account?.kind === 'github' ? f.account.identifier : null;
    const others = logins.filter((l) => l.toLowerCase() !== own?.toLowerCase());
    // A login volume of another account counts even when gh can't read it.
    const foreign = f.mounts.filter((x) => x.type === 'volume' && x.name !== null && x.name !== f.account?.loginStore && f.loginVolumes.includes(x.name)).map((x) => `the volume "${x.name}"`);
    const extra = [...others.map((l) => `the GitHub login ${l}`), ...foreign];
    if (own === null) {
      const why = f.account ? `The project's account is ${displayNameOf(f.account)}, which is not a GitHub account` : 'The project has no version control account';
      items.push(
        extra.length > 0
          ? item('github', title, 'warn', `${why}, but the container holds ${joinList(extra)}. ACC can't change this container.`)
          : item('github', title, 'pass', `${why}, and the container holds no other login.`),
      );
    } else if (!f.probe.tools.gh) {
      items.push(item('github', title, 'fail', `The container has no GitHub CLI, so ACC can't fetch the token for ${own}.`));
    } else if (!m) {
      items.push(item('github', title, 'fail', `Nothing is mounted at ${target}, so the GitHub login for ${own} would not survive a rebuild.`));
    } else if (!logins.some((l) => l.toLowerCase() === own.toLowerCase())) {
      items.push(item('github', title, 'fail', `The GitHub login volume does not hold ${own}, the login of the project's account.`));
    } else if (extra.length > 0 || sharedMounted) {
      items.push(
        item(
          'github',
          title,
          'warn',
          `The container holds ${extra.length > 0 ? joinList(extra) : 'the shared GitHub volume'} besides ${own}. An agent here could use an account that is not the project's. ACC can't change this container.`,
        ),
      );
    } else {
      items.push(item('github', title, 'pass', `The container has the GitHub CLI and a login for ${own} only.`));
    }
  }

  // 5. Every tool and login volume that the ACC container had.
  {
    const title = "The ACC container's tools";
    const missing: string[] = [];
    if (!f.probe.tools.git) missing.push('git');
    const def = f.accDefinition;
    if (def?.template === 'node' && !f.probe.tools.node) missing.push('Node');
    if (def?.template === 'python' && !f.probe.pythonFull) missing.push('a full Python 3');
    if (def?.template === 'salesforce' && !f.probe.tools.sf) missing.push('the sf CLI');
    if (def?.addons.includes('playwright') && !f.probe.playwrightBrowser) missing.push("Playwright's Chromium");
    for (const dm of def?.mounts ?? []) {
      // ACC mounts its volumes under /home/vscode. Compare under the remote user's home.
      const rel = path.posix.relative(VSCODE_HOME, dm.target);
      const m = mountAt(f.mounts, path.posix.join(home, rel));
      if (!m || m.type !== 'volume' || m.name !== dm.source) missing.push(`the "${dm.source}" volume at ~/${rel}`);
    }
    if (missing.length > 0) {
      items.push(item('acc-tools', title, 'fail', `The container lacks ${joinList(missing)}.`));
    } else if (def && (def.template || def.addons.length > 0)) {
      items.push(item('acc-tools', title, 'pass', 'The container has every tool and login volume that the ACC container has.'));
    } else {
      items.push(item('acc-tools', title, 'pass', 'The container has git. The project has no ACC template or add-ons to match.'));
    }
  }

  // Spec 6.4, first list, item 8: compare the global CLAUDE.md with the host's copy.
  {
    const title = 'Global CLAUDE.md matches the host';
    if (f.hostClaudeMd === null) {
      items.push(item('global-claude-md', title, 'warn', "ACC can't read the host's global CLAUDE.md, so it can't compare the two."));
    } else if (f.containerClaudeMd === null) {
      items.push(item('global-claude-md', title, 'warn', "The container has no global CLAUDE.md. Changes to the host's copy would not reach agents here."));
    } else if (sha(f.containerClaudeMd) !== sha(f.hostClaudeMd)) {
      items.push(
        item('global-claude-md', title, 'warn', "The container's global CLAUDE.md differs from the host's copy. A change Dave makes on the host would not reach agents here."),
      );
    } else {
      items.push(item('global-claude-md', title, 'pass', "The container's global CLAUDE.md matches the host's copy."));
    }
  }

  // Spec 6.4, "Nested projects": warn when the container exposes other projects.
  if (f.exposedProjects.length > 0) {
    items.push(
      item(
        'nested-projects',
        'Other projects stay hidden',
        'warn',
        `The container can read these other project folders: ${joinList(f.exposedProjects)}. ACC can't change a container that VS Code built.`,
      ),
    );
  } else {
    items.push(item('nested-projects', 'Other projects stay hidden', 'pass', 'The container exposes no other project folder.'));
  }

  const overall: CheckStatus = items.some((i) => i.status === 'fail') ? 'fail' : items.some((i) => i.status === 'warn') ? 'warn' : 'pass';
  return { overall, items, checkedAt: f.checkedAt ?? new Date().toISOString(), containerName: f.containerName };
}

function joinList(xs: string[]): string {
  if (xs.length <= 1) return xs.join('');
  if (xs.length === 2) return `${xs[0]} and ${xs[1]}`;
  return `${xs.slice(0, -1).join(', ')}, and ${xs[xs.length - 1]}`;
}

/**
 * Lists other projects that a container can read. A project is exposed when
 * its host folder lies inside a bind source and no deeper mount covers it.
 */
export function findExposedProjects(
  mounts: MountInfo[],
  selfHostPath: string,
  others: { relPath: string; hostPath: string | null }[],
): string[] {
  const exposed: string[] = [];
  for (const other of others) {
    if (!other.hostPath || hostRelative(other.hostPath, selfHostPath) !== null) continue; // itself or an ancestor
    for (const m of mounts) {
      if (m.type !== 'bind') continue;
      const rel = hostRelative(m.source, other.hostPath);
      if (rel === null) continue;
      const inside = rel ? path.posix.join(m.destination, rel) : m.destination;
      const covered = mounts.some((c) => {
        if (c === m) return false;
        const d = path.posix.normalize(c.destination);
        return inside === d || inside.startsWith(d + '/') ? d.length > m.destination.length : false;
      });
      if (!covered) {
        exposed.push(other.relPath);
        break;
      }
    }
  }
  return exposed.sort();
}
