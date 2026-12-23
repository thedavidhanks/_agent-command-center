import { describe, expect, it } from 'vitest';
import { hostPathsEqual, normalizeHostWorkspaceDir, PathTranslator } from '../src/server/paths.js';

describe('normalizeHostWorkspaceDir', () => {
  it('resolves the trailing /.. in the Windows dev container value', () => {
    expect(normalizeHostWorkspaceDir('c:\\Users\\example\\workspace\\_agent-command-center/..')).toEqual({
      flavor: 'win32',
      root: 'c:\\Users\\example\\workspace',
    });
  });

  it('handles forward slashes and an uppercase drive', () => {
    expect(normalizeHostWorkspaceDir('C:/Users/example/workspace/').root).toBe('C:\\Users\\example\\workspace');
  });

  it('keeps a drive root', () => {
    expect(normalizeHostWorkspaceDir('D:\\').root).toBe('D:\\');
  });

  it('resolves the trailing /.. in the macOS value', () => {
    expect(normalizeHostWorkspaceDir('/Users/dave/workspace/_agent-command-center/..')).toEqual({
      flavor: 'posix',
      root: '/Users/dave/workspace',
    });
  });

  it('rejects an empty or relative value', () => {
    expect(() => normalizeHostWorkspaceDir('  ')).toThrow();
    expect(() => normalizeHostWorkspaceDir('workspace')).toThrow();
  });
});

describe('PathTranslator on Windows', () => {
  const t = new PathTranslator('/workspace', 'c:\\Users\\example\\workspace\\_agent-command-center/..');

  it('translates a container path to a host path', () => {
    expect(t.containerToHost('/workspace/sample-notes/trip-assistant')).toBe(
      'c:\\Users\\example\\workspace\\sample-notes\\trip-assistant',
    );
    expect(t.containerToHost('/workspace')).toBe('c:\\Users\\example\\workspace');
  });

  it('refuses paths outside the workspace', () => {
    expect(t.containerToHost('/etc/passwd')).toBeNull();
    expect(t.containerToHost('/workspace/../etc')).toBeNull();
    expect(t.containerToHost('/workspaces/other')).toBeNull();
    expect(t.containerToHost('relative/path')).toBeNull();
  });

  it('translates a host path to a container path and ignores drive-letter case', () => {
    expect(t.hostToContainer('C:\\Users\\example\\workspace\\sample-notes\\trip-assistant')).toBe(
      '/workspace/sample-notes/trip-assistant',
    );
    expect(t.hostToContainer('c:/Users/example/workspace/alpha/')).toBe('/workspace/alpha');
    expect(t.hostToContainer('c:\\Users\\example\\workspace')).toBe('/workspace');
  });

  it('refuses host paths outside the workspace or on another drive', () => {
    expect(t.hostToContainer('c:\\Users\\example\\Documents')).toBeNull();
    expect(t.hostToContainer('d:\\Users\\example\\workspace\\alpha')).toBeNull();
    expect(t.hostToContainer('c:\\Users\\example\\workspace2\\alpha')).toBeNull();
    expect(t.hostToContainer('/Users/dave/workspace/alpha')).toBeNull();
  });

  it('round-trips', () => {
    const p = '/workspace/acme-trading-system/acme-trader';
    expect(t.hostToContainer(t.containerToHost(p)!)).toBe(p);
  });
});

describe('PathTranslator on macOS', () => {
  const t = new PathTranslator('/workspace', '/Users/dave/workspace/_agent-command-center/..');

  it('translates both ways', () => {
    expect(t.containerToHost('/workspace/sample-notes/chore-planner')).toBe('/Users/dave/workspace/sample-notes/chore-planner');
    expect(t.hostToContainer('/Users/dave/workspace/sample-notes/chore-planner')).toBe('/workspace/sample-notes/chore-planner');
  });

  it('refuses Windows paths and paths outside the workspace', () => {
    expect(t.hostToContainer('c:\\Users\\dave\\workspace\\x')).toBeNull();
    expect(t.hostToContainer('/Users/dave/Documents')).toBeNull();
  });
});

describe('PathTranslator without HOST_WORKSPACE_DIR', () => {
  it('returns null for host translations', () => {
    const t = new PathTranslator('/workspace', null);
    expect(t.containerToHost('/workspace/a')).toBeNull();
    expect(t.hostToContainer('/Users/dave/workspace/a')).toBeNull();
    expect(t.relativeFromContainer('/workspace/a/b')).toBe('a/b');
  });
});

describe('hostPathsEqual', () => {
  it('ignores case and separators on Windows', () => {
    expect(hostPathsEqual('c:\\Users\\example\\workspace\\x', 'C:/Users/example/workspace/x/')).toBe(true);
  });
  it('respects case on posix', () => {
    expect(hostPathsEqual('/Users/dave/x', '/Users/Dave/x')).toBe(false);
    expect(hostPathsEqual('/Users/dave/x/', '/Users/dave/x')).toBe(true);
  });
  it('never equates a Windows path with a posix path', () => {
    expect(hostPathsEqual('c:\\x', '/x')).toBe(false);
  });
});
