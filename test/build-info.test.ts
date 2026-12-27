import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadBuildInfo } from '../src/server/build-info.js';

describe('build info (spec section 6.16, item 7)', () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const makeRoot = () => {
    dir = mkdtempSync(path.join(tmpdir(), 'acc-build-info-'));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '9.8.7' }));
    mkdirSync(path.join(dir, 'dist', 'node', 'server'), { recursive: true });
    return path.join(dir, 'dist', 'node', 'server');
  };

  it('reads dist/build-info.json in a built server', () => {
    const here = makeRoot();
    writeFileSync(
      path.join(dir, 'dist', 'build-info.json'),
      JSON.stringify({ version: '9.8.7', commit: 'abc123', commitDate: '2026-12-27T03:44:13+00:00', builtAt: '2026-12-27T04:00:00Z' }),
    );
    expect(loadBuildInfo({ here })).toEqual({ version: '9.8.7', commit: 'abc123', commitDate: '2026-12-27T03:44:13+00:00', builtAt: '2026-12-27T04:00:00Z' });
  });

  it('keeps the version and reports an unknown commit when the file is missing or blank', () => {
    const here = makeRoot();
    expect(loadBuildInfo({ here })).toEqual({ version: '9.8.7', commit: null, commitDate: null, builtAt: null });
    writeFileSync(path.join(dir, 'dist', 'build-info.json'), JSON.stringify({ version: '9.8.7', commit: '', commitDate: '' }));
    expect(loadBuildInfo({ here }).commit).toBeNull();
  });
});
