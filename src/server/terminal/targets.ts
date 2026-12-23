// Maps what the browser asks for to a container and a command (milestone
// M21, spec sections 6.8 items 3 and 9, and 6.10 item 1a).
//
// The browser names a purpose and an ACC id. It never names a container, a
// user, or a command. This module checks the id against what ACC knows and
// builds the plan:
//   1. A sign-in alert names its runtime and its check. The runtime must be
//      one that ACC knows and that runs now.
//   2. A reminder, and the Settings page's Google sign-in, use a running
//      runtime that mounts the shared gcloud volume. Without one, they use a
//      throwaway container that mounts only that volume.
//   3. A split GitHub volume uses a throwaway container that mounts only that
//      account's volume. The account picks the volume, so the other
//      account's volume can never be mounted.
// Every terminal runs as vscode, never as root.
import { GH_ACCOUNTS, type GhAccount, type GhVolumeStatus } from '../../shared/accounts.js';
import type { Alert } from '../../shared/alerts.js';
import {
  alertTerminalSignin,
  TERMINAL_PURPOSES,
  type TerminalPurpose,
  type TerminalRequest,
  type TerminalSignin,
} from '../../shared/terminal.js';
import { TARGETS, VSCODE_USER } from '../runtime/constants.js';

/** The only user that a terminal runs as. */
export const TERMINAL_USER = VSCODE_USER;

/**
 * The Google sign-in. The container has no browser and no forwarded callback
 * port, so gcloud prints a link and asks for the code that Google shows.
 */
export const GCLOUD_TERMINAL_ARGV = ['gcloud', 'auth', 'login', '--update-adc', '--no-launch-browser'];
/** The GitHub sign-in. gh asks how to sign in and prints a one-time code for the browser. */
export const GH_TERMINAL_ARGV = ['gh', 'auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--insecure-storage'];
/** A login shell, for fixing Bitbucket credentials inside a repo dev container. */
export const SHELL_TERMINAL_ARGV = ['sh', '-c', 'if command -v bash >/dev/null 2>&1; then exec bash -l; fi; exec sh -l'];
/** The Salesforce device login. sf org login web needs port 1717, which a docker exec does not forward (spec section 11, item 10). */
export function sfTerminalArgv(alias: string): string[] {
  return ['sf', 'org', 'login', 'device', '--alias', alias];
}

/** Salesforce aliases that ACC passes to sf. */
const SF_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,79}$/;

/** A refusal whose message ACC shows to Dave as it is. */
export class TerminalRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerminalRefused';
  }
}

/** A running runtime as the terminal needs to know it. */
export interface TerminalRuntime {
  /** The container name, which sign-in alerts use as their runtime ID. */
  name: string;
  /** The container ID, which the exec uses. */
  containerId: string;
  /** The runtime's remote user, when ACC knows it. */
  user: string | null;
  /** The project folder inside the container. */
  cwd: string | null;
  volumes: { gcloud?: string; gh?: string; sf?: string };
}

export interface TerminalRuntimeSource {
  /** The running containers that ACC knows. */
  list(): Promise<TerminalRuntime[]>;
}

export type TerminalTarget =
  | { kind: 'runtime'; containerId: string; name: string }
  | {
      kind: 'throwaway';
      /** A short word for the container name, such as gcloud or gh-work. */
      slot: string;
      volume: string;
      mountTarget: string;
      image: string;
    };

/** What ACC does after the command exits with code 0. */
export type TerminalFollowUp =
  | { kind: 'google'; runtimeId: string | null }
  | { kind: 'runtime-check'; runtimeId: string }
  | { kind: 'gh-volume'; account: GhAccount }
  | { kind: 'none' };

export interface TerminalPlan {
  /** One terminal per key may be open at a time. */
  key: string;
  purpose: TerminalPurpose;
  signin: TerminalSignin;
  title: string;
  account: string;
  argv: string[];
  env: Record<string, string>;
  workdir?: string;
  target: TerminalTarget;
  followUp: TerminalFollowUp;
}

export interface TerminalResolverDeps {
  alerts: { get(id: number): Alert | null };
  runtimes: TerminalRuntimeSource;
  /** The org alias behind a Salesforce sign-in alert, from the auth monitor's outcomes. */
  sfAlias?: (alert: Alert) => string | null;
  /** The shared gcloud volume's name. */
  gcloudVolume: () => string;
  /** Each account's split GitHub volume. */
  ghVolumes: () => Record<GhAccount, string>;
  /** Each account's GitHub login, for the panel's words. */
  ghLogins: () => Record<GhAccount, string>;
  /** Reads what a split volume holds. M18's GhVolumeService.checkVolume. */
  ghVolumeStatus: (account: GhAccount) => Promise<GhVolumeStatus>;
  /** The throwaway containers' image. It must hold sh, gh, and gcloud. */
  image: () => string;
  imageExists: () => Promise<boolean>;
}

const TITLES: Record<TerminalSignin, string> = {
  gcloud: 'Sign in to Google Cloud',
  gh: 'Sign in to GitHub',
  sf: 'Sign in to Salesforce',
  shell: 'Shell for fixing a sign-in',
};

/** Reads the raw query into a request, or refuses it. */
export function parseTerminalRequest(query: Record<string, unknown>): TerminalRequest {
  const purpose = query.purpose;
  if (typeof purpose !== 'string' || !(TERMINAL_PURPOSES as readonly string[]).includes(purpose)) {
    throw new TerminalRefused('ACC does not know that terminal purpose.');
  }
  const id = query.id;
  if (id !== undefined && (typeof id !== 'string' || id.length > 40)) throw new TerminalRefused('The terminal id is not valid.');
  return { purpose: purpose as TerminalPurpose, ...(id !== undefined ? { id } : {}) };
}

export class TerminalResolver {
  constructor(private readonly d: TerminalResolverDeps) {}

  async resolve(req: TerminalRequest): Promise<TerminalPlan> {
    switch (req.purpose) {
      case 'signin-alert':
        return this.forAlert(req.id);
      case 'google':
        if (req.id !== undefined) throw new TerminalRefused('A Google sign-in takes no id.');
        return this.google('google', null);
      case 'github-volume':
        return this.ghVolume(req.id);
    }
  }

  private async runtimeNamed(name: string | null): Promise<TerminalRuntime | null> {
    if (!name) return null;
    return (await this.d.runtimes.list()).find((r) => r.name === name) ?? null;
  }

  /** Refuses a runtime whose remote user is not vscode. */
  private checkUser(rt: TerminalRuntime): void {
    if (rt.user && rt.user !== TERMINAL_USER) {
      throw new TerminalRefused(`The runtime ${rt.name} runs as ${rt.user}. ACC opens terminals only as ${TERMINAL_USER}.`);
    }
  }

  private runtimeTarget(rt: TerminalRuntime): TerminalTarget {
    return { kind: 'runtime', containerId: rt.containerId, name: rt.name };
  }

  private async forAlert(id: string | undefined): Promise<TerminalPlan> {
    if (!id || !/^[1-9][0-9]{0,9}$/.test(id)) throw new TerminalRefused('The alert id is not valid.');
    const alert = this.d.alerts.get(Number(id));
    if (!alert || alert.status !== 'open') throw new TerminalRefused('That alert is no longer open.');
    const signin = alertTerminalSignin(alert);
    if (!signin) throw new TerminalRefused('That alert has no sign-in that a terminal can fix.');
    if (signin === 'gcloud') return this.google('signin-alert', alert.runtimeId);

    const rt = await this.runtimeNamed(alert.runtimeId);
    if (!rt) {
      throw new TerminalRefused(
        alert.runtimeId
          ? `The runtime ${alert.runtimeId} is not running, or ACC does not know it. Start it, then open the terminal again.`
          : 'The alert names no runtime, so ACC does not know where to open the terminal.',
      );
    }
    this.checkUser(rt);
    const base = {
      purpose: 'signin-alert' as const,
      signin,
      title: TITLES[signin],
      env: {},
      ...(rt.cwd ? { workdir: rt.cwd } : {}),
      target: this.runtimeTarget(rt),
      followUp: { kind: 'runtime-check', runtimeId: rt.name } as TerminalFollowUp,
    };
    if (signin === 'gh') {
      return {
        ...base,
        key: `runtime:${rt.name}:gh`,
        argv: GH_TERMINAL_ARGV,
        account: rt.volumes.gh
          ? `The sign-in changes the GitHub login in the ${rt.volumes.gh} volume, which ${rt.name} mounts.`
          : `The sign-in changes the GitHub login inside ${rt.name} only.`,
      };
    }
    if (signin === 'sf') {
      const alias = this.d.sfAlias?.(alert) ?? null;
      if (!alias || !SF_ALIAS.test(alias)) throw new TerminalRefused('ACC could not tell which Salesforce org this alert is about.');
      return {
        ...base,
        title: `Sign in to Salesforce org ${alias}`,
        key: `runtime:${rt.name}:sf:${alias}`,
        argv: sfTerminalArgv(alias),
        account: rt.volumes.sf
          ? `The sign-in stores the Salesforce org ${alias} in the ${rt.volumes.sf} volume, which ${rt.name} mounts.`
          : `The sign-in stores the Salesforce org ${alias} inside ${rt.name} only.`,
      };
    }
    return {
      ...base,
      key: `runtime:${rt.name}:shell`,
      argv: SHELL_TERMINAL_ARGV,
      account: `This is a shell in ${rt.name}. Fix the Bitbucket credentials there, then type exit. ACC checks the runtime again afterward.`,
    };
  }

  /**
   * The Google sign-in. The alert's own runtime wins when it runs. Next comes
   * any running runtime that mounts the shared gcloud volume. Last comes a
   * throwaway container that mounts only that volume.
   */
  private async google(purpose: TerminalPurpose, runtimeId: string | null): Promise<TerminalPlan> {
    const volume = this.d.gcloudVolume();
    const list = await this.d.runtimes.list();
    const own = runtimeId ? list.find((r) => r.name === runtimeId) : undefined;
    const shared = [...list].filter((r) => r.volumes.gcloud === volume && (!r.user || r.user === TERMINAL_USER)).sort((a, b) => a.name.localeCompare(b.name));
    const rt = own ?? shared[0];
    const base = { purpose, signin: 'gcloud' as const, title: TITLES.gcloud, argv: GCLOUD_TERMINAL_ARGV, env: {} };
    if (rt) {
      this.checkUser(rt);
      const vol = rt.volumes.gcloud;
      return {
        ...base,
        key: vol ? `volume:${vol}` : `runtime:${rt.name}:gcloud`,
        ...(rt.cwd ? { workdir: rt.cwd } : {}),
        target: this.runtimeTarget(rt),
        account: vol
          ? `The sign-in changes the Google login in the ${vol} volume. Every runtime that mounts that volume shares it.`
          : `The sign-in changes the Google login inside ${rt.name} only.`,
        followUp: { kind: 'google', runtimeId: rt.name },
      };
    }
    if (!(await this.d.imageExists())) {
      throw new TerminalRefused(
        `No runtime that mounts the ${volume} volume is running, and the ${this.d.image()} image is not built yet. Start a project's runtime, or build the image on the Settings page, then try again.`,
      );
    }
    return {
      ...base,
      key: `volume:${volume}`,
      target: { kind: 'throwaway', slot: 'gcloud', volume, mountTarget: TARGETS.gcloud, image: this.d.image() },
      account: `The container mounts only the ${volume} volume. The sign-in changes the Google login that every runtime with that volume shares.`,
      followUp: { kind: 'google', runtimeId: null },
    };
  }

  private async ghVolume(id: string | undefined): Promise<TerminalPlan> {
    if (!id || !(GH_ACCOUNTS as readonly string[]).includes(id)) throw new TerminalRefused('The account must be personal or work.');
    const account = id as GhAccount;
    // The account picks the volume. The other account's volume is never part of the plan.
    const volume = this.d.ghVolumes()[account];
    const login = this.d.ghLogins()[account] ?? '';
    const status = await this.d.ghVolumeStatus(account);
    if (status.state === 'wrong' || status.state === 'mixed' || status.state === 'error') throw new TerminalRefused(status.message);
    if (status.state === 'unknown' || !(await this.d.imageExists())) {
      throw new TerminalRefused(`Build the ${this.d.image()} image first. The sign-in container runs from it.`);
    }
    return {
      key: `volume:${volume}`,
      purpose: 'github-volume',
      signin: 'gh',
      title: `Sign in to GitHub for the ${account} account`,
      argv: GH_TERMINAL_ARGV,
      env: { GH_CONFIG_DIR: TARGETS.gh, GH_NO_UPDATE_NOTIFIER: '1' },
      target: { kind: 'throwaway', slot: `gh-${account}`, volume, mountTarget: TARGETS.gh, image: this.d.image() },
      account:
        `The container mounts only the ${volume} volume, which belongs to the ${account} account.` +
        (login ? ` Sign in as ${login}.` : '') +
        ` The other account's volume is not mounted.` +
        (status.state === 'missing' ? ` Docker creates ${volume}, because it does not exist yet.` : ''),
      followUp: { kind: 'gh-volume', account },
    };
  }
}
