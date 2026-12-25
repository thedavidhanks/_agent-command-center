// A fake Docker CLI for the Bitbucket login volume tests (milestone M24). It
// keeps volumes in memory as a credentials-file line, or no line at all. A
// fill writes the exact stdin line it received, the way the real container's
// shell script does, so a test can prove the token never reached a command
// line or the fake's "docker inspect" output.
//
// Every token here is invented.
import type { CommandOptions, CommandResult, CommandRunner } from '../../src/server/runtime/command.js';

export interface FakeRun {
  args: string[];
  input: string | null;
  holdStdin: boolean;
}

export class FakeBitbucketDocker implements CommandRunner {
  /** Volume name to its one credentials line, or "" for "exists but empty", or absent for "no such volume". */
  volumes = new Map<string, string>();
  /** A volume name to force a bad-shape file, bypassing the normal fill path. */
  badShape = new Set<string>();
  imageReady = true;
  calls: string[][] = [];
  runs: FakeRun[] = [];
  removed: string[] = [];

  async run(_command: string, args: string[], opts: CommandOptions = {}): Promise<CommandResult> {
    this.calls.push(args);
    const ok = (stdout = ''): CommandResult => ({ code: 0, stdout, stderr: '' });
    if (args[0] === 'volume' && args[1] === 'inspect') {
      const name = args[args.length - 1]!;
      return this.volumes.has(name) ? ok(`${name}\n`) : { code: 1, stdout: '', stderr: `Error response from daemon: get ${name}: no such volume` };
    }
    if (args[0] === 'volume' && args[1] === 'rm') {
      const name = args[args.length - 1]!;
      return this.volumes.delete(name) ? ok(`${name}\n`) : { code: 1, stdout: '', stderr: `Error response from daemon: get ${name}: no such volume` };
    }
    if (args[0] === 'image' && args[1] === 'inspect') return this.imageReady ? ok('sha256:abc\n') : { code: 1, stdout: '', stderr: 'Error: No such image' };
    if (args[0] === 'rm') {
      this.removed.push(args[args.length - 1]!);
      return ok();
    }
    if (args[0] === 'run') {
      const input = opts.input === undefined ? null : String(opts.input);
      this.runs.push({ args, input, holdStdin: opts.holdStdin === true });
      const mount = args[args.indexOf('--mount') + 1] ?? '';
      const volume = /source=([^,]+)/.exec(mount)?.[1] ?? '';
      if (args.includes('acc.kind=bitbucket-volume-check')) {
        if (!this.volumes.has(volume)) return { code: 1, stdout: '', stderr: 'a check must never mount a missing volume' };
        if (this.badShape.has(volume)) return ok('@@ACC-BADSHAPE@@\n');
        const line = this.volumes.get(volume)!;
        if (!line) return ok('@@ACC-NO-CREDS@@\n');
        const rest = line.replace(/^https:\/\//, '');
        const user = rest.split(':')[0]!;
        const host = rest.split('@').slice(-1)[0]!;
        return ok(`user=${user}\nhost=${host}\n`);
      }
      if (args.includes('acc.kind=bitbucket-volume-fill')) {
        const line = (input ?? '').trim();
        if (!line) return { code: 3, stdout: '', stderr: 'ACC sent no credential line.' };
        if (!/^https:\/\/[^:]+:[^@]+@bitbucket\.org$/.test(line)) return { code: 4, stdout: '', stderr: 'ACC sent a credential line in the wrong shape.' };
        this.volumes.set(volume, line);
        this.badShape.delete(volume);
        return ok('@@ACC-FILLED@@\n');
      }
    }
    return { code: 1, stdout: '', stderr: `unexpected docker call: ${args.join(' ')}` };
  }

  /** The volumes that a run mounted. */
  static mounts(run: FakeRun): string[] {
    return run.args.flatMap((a, i) => (run.args[i - 1] === '--mount' ? [/source=([^,]+)/.exec(a)?.[1] ?? ''] : []));
  }
}
