// Types for fake-volume-docker.mjs, which the Playwright launcher also imports as plain JavaScript.
import type { CommandOptions, CommandResult } from '../../src/server/runtime/command.js';

export interface FakeCall {
  args: string[];
  stdin: string | null;
}

export interface FakeVolume {
  name: string;
  labels: Record<string, string>;
  dir: string;
}

export interface FakeVolumeDocker {
  run(command: string, args: string[], opts?: CommandOptions): Promise<CommandResult>;
  calls: FakeCall[];
  volumes: Map<string, FakeVolume>;
  sources: Record<string, string>;
  addForeignVolume(name: string, labels?: Record<string, string>): void;
  list(name: string): string[] | null;
  volumeDir(name: string): string;
}

export function createFakeVolumeDocker(opts: { root: string; sources?: Record<string, string>; gitEnv?: NodeJS.ProcessEnv }): FakeVolumeDocker;
