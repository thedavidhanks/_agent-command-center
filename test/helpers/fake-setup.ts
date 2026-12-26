// Fakes for the setup module (Phase 8): a Docker CLI that knows one container
// and runs the host path proof on this machine, gcloud, and accounts.
import { execFileSync } from 'node:child_process';
import type { AccountView } from '../../src/shared/account-model.js';
import type { CommandResult, CommandRunner } from '../../src/server/runtime/command.js';
import type { SetupAccounts } from '../../src/server/setup/types.js';

const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
const fail = (stderr: string, code = 1): CommandResult => ({ code, stdout: '', stderr });

export class FakeDocker implements CommandRunner {
  calls: string[][] = [];
  runs: string[][] = [];
  down = false;
  images = new Set(['sha256:own', 'acc:tag', 'acc-runner:latest']);
  /** Runs in place of `docker build`. */
  build: () => Promise<CommandResult> = async () => ok();
  builds = 0;
  mount: { Type: string; Source: string; Name?: string; Destination: string; RW: boolean } | null = null;
  /** What gcloud answers. */
  gcloud: CommandResult = ok('secret-token');

  /** @param folders Host paths and the local folders that stand in for them. */
  constructor(readonly folders: Record<string, string> = {}) {}

  async run(command: string, args: string[]): Promise<CommandResult> {
    this.calls.push(command === 'docker' ? args : [command, ...args]);
    if (command === 'gcloud') return this.gcloud;
    if (this.down) return fail('Cannot connect to the Docker daemon at unix:///var/run/docker.sock.');
    if (args[0] === 'version') return ok('29.0.0\n');
    if (args[0] === 'container' && args[1] === 'inspect') {
      if (args[2] !== 'self') return { ...fail(`Error: No such container: ${args[2]}`), stdout: '[]' };
      return ok(JSON.stringify([{ Id: 'self', Name: '/self', Created: '', Image: 'sha256:own', Config: { Image: 'acc:tag' }, Mounts: this.mount ? [this.mount] : [] }]));
    }
    if (args[0] === 'image') return this.images.has(args.at(-1)!) ? ok('id') : fail('No such image');
    if (args[0] === 'build') {
      this.builds++;
      const r = await this.build();
      if (r.code === 0) this.images.add(args[args.indexOf('--tag') + 1]!);
      return r;
    }
    if (args[0] === 'run') {
      this.runs.push(args);
      const source = /source=([^,]*)/.exec(args.find((a) => a.startsWith('type=bind'))!)![1]!;
      const dir = this.folders[source];
      if (!dir) return fail(`invalid mount config for type "bind": bind source path does not exist: ${source}`, 125);
      return ok(execFileSync('sh', ['-c', args.at(-1)!.replace('/acc-host-path-check', `'${dir}'`)], { encoding: 'utf8' }));
    }
    return ok();
  }
}

export function fakeAccount(id: string, check: boolean | null, over: Partial<AccountView> = {}): AccountView {
  return {
    id, kind: 'github', label: null, identifier: `octo-${id}`, displayName: `octo-${id}`, commitName: 'A', commitEmail: 'a@example.com', settings: null,
    secretConfigured: true, readyToCheck: true, canCopyLogin: false, projects: [], createdAt: '2026-12-25T00:00:00.000Z',
    lastCheck: check === null ? null : { ok: check, at: '2026-12-25T01:00:00.000Z', message: check ? 'It works.' : 'The token expired.' },
    ...over,
  };
}

/** Accounts that a test can change at any time. `outcome` is what checkAccount finds. */
export class FakeAccounts implements SetupAccounts {
  list: AccountView[] = [];
  checked: string[] = [];
  outcome = true;
  vcAccounts = () => this.list;
  prefills = () => [{ key: 'github-1', kind: 'github' as const, label: 'Volunteer', fields: { login: 'octo-volunteer' } }];
  checkAccount = async (id: string) => {
    this.checked.push(id);
    this.list = this.list.map((a) => (a.id === id ? fakeAccount(id, this.outcome) : a));
  };
}
