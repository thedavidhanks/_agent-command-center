// Fakes for the browser terminal tests (milestone M21). FakeTty stands in for
// the Docker Engine API's TTY exec, and FakeTerminalDocker stands in for the
// Docker CLI that starts and removes throwaway sign-in containers. No test
// with these fakes reaches Docker.
import { Duplex } from 'node:stream';
import type { CommandOptions, CommandResult } from '../../src/server/runtime/command.js';
import type { TtyBackend, TtyExec, TtyExecSpec } from '../../src/server/terminal/engine.js';
import { FakeGhDocker } from './fake-gh-docker.js';

export class FakeExec implements TtyExec {
  readonly stream: Duplex;
  readonly written: string[] = [];
  readonly resizes: [number, number][] = [];
  code: number | null = null;
  isRunning = true;

  constructor(readonly spec: TtyExecSpec, onInput?: (exec: FakeExec, text: string) => void) {
    this.stream = new Duplex({
      read() {},
      write: (chunk: Buffer, _enc, cb) => {
        const text = chunk.toString('utf8');
        this.written.push(text);
        onInput?.(this, text);
        cb();
      },
    });
  }

  /** Sends text to the browser as if the process printed it. */
  print(text: string): void {
    this.stream.push(Buffer.from(text, 'utf8'));
  }

  /** Ends the process with an exit code. */
  exit(code: number): void {
    this.code = code;
    this.isRunning = false;
    this.stream.push(null);
  }

  async resize(cols: number, rows: number): Promise<void> {
    this.resizes.push([cols, rows]);
  }

  async exitCode(): Promise<number | null> {
    return this.isRunning ? null : this.code;
  }

  async running(): Promise<boolean> {
    return this.isRunning;
  }
}

export class FakeTty implements TtyBackend {
  readonly execs: FakeExec[] = [];
  /** Makes the next open fail with this message. */
  failNext: string | null = null;

  constructor(private readonly onInput?: (exec: FakeExec, text: string) => void) {}

  async open(spec: TtyExecSpec): Promise<FakeExec> {
    if (this.failNext) {
      const msg = this.failNext;
      this.failNext = null;
      throw new Error(msg);
    }
    const exec = new FakeExec(spec, this.onInput);
    this.execs.push(exec);
    return exec;
  }

  get last(): FakeExec {
    const e = this.execs[this.execs.length - 1];
    if (!e) throw new Error('No terminal was opened');
    return e;
  }
}

/** Echoes each input line and exits with code 0 on "exit". */
export const echoUntilExit = (exec: FakeExec, text: string) => {
  if (text.trim() === 'exit') exec.exit(0);
  else exec.print(text);
};

/** The fake Docker CLI for the volume checks plus the terminal's throwaway containers and kill execs. */
export class FakeTerminalDocker extends FakeGhDocker {
  started: string[][] = [];
  execs: string[][] = [];
  /** Throwaway containers that run now, by name. */
  live = new Set<string>();
  private seq = 0;

  override async run(command: string, args: string[], opts: CommandOptions = {}): Promise<CommandResult> {
    if (args[0] === 'run' && args.includes('acc.kind=terminal-signin')) {
      this.calls.push(args);
      this.started.push(args);
      const name = args[args.indexOf('--name') + 1]!;
      this.live.add(name);
      this.seq += 1;
      return { code: 0, stdout: `${'abc123'.repeat(10)}${String(this.seq).padStart(4, '0')}\n`, stderr: '' };
    }
    if (args[0] === 'rm') this.live.delete(args[args.length - 1]!);
    if (args[0] === 'exec') {
      this.calls.push(args);
      this.execs.push(args);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'ps') {
      this.calls.push(args);
      return { code: 0, stdout: [...this.live].join('\n'), stderr: '' };
    }
    return super.run(command, args, opts);
  }

  /** The volumes that a throwaway terminal container mounted. */
  static terminalMounts(args: string[]): string[] {
    return args.flatMap((a, i) => (args[i - 1] === '--mount' ? [a] : []));
  }
}
