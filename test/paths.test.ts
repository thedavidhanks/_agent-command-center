import { describe, expect, it } from 'vitest';
import { hostPathsEqual, normalizeHostWorkspaceDir, PathTranslator } from '../src/server/paths.js';

describe('normalizeHostWorkspaceDir', () => {
  it('resolves the trailing /.. in the Windows dev container value', () => {
    expect(normalizeHostWorkspaceDir('c:\\Users\\dave_\\workspace\\_agent-command-center/..')).toEqual({
      flavor: 'win32',
      root: 'c:\\Users\\dave_\\workspace',
    });
  });

  it('handles forward slashes and an uppercase drive', () => {
    expect(normalizeHostWorkspaceDir('C:/Users/dave_/workspace/').root).toBe('C:\\Users\\dave_\\workspace');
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
  const t = new PathTranslator('/workspace', 'c:\\Users\\dave_\\workspace\\_agent-command-center/..');

  it('translates a container path to a host path', () => {
    expect(t.containerToHost('/workspace/claude-convos/travel-assistant')).toBe(
      'c:\\Users\\dave_\\workspace\\claude-convos\\travel-assistant',
    );
    expect(t.containerToHost('/workspace')).toBe('c:\\Users\\dave_\\workspace');
  });

  it('refuses paths outside the workspace', () => {
    expect(t.containerToHost('/etc/passwd')).toBeNull();
    expect(t.containerToHost('/workspace/../etc')).toBeNull();
    expect(t.containerToHost('/workspaces/other')).toBeNull();
    expect(t.containerToHost('relative/path')).toBeNull();
  });

  it('translates a host path to a container path and ignores drive-letter case', () => {
    expect(t.hostToContainer('C:\\Users\\dave_\\workspace\\claude-convos\\travel-assistant')).toBe(
      '/workspace/claude-convos/travel-assistant',
    );
    expect(t.hostToContainer('c:/Users/dave_/workspace/alpha/')).toBe('/workspace/alpha');
    expect(t.hostToContainer('c:\\Users\\dave_\\workspace')).toBe('/workspace');
  });

  it('refuses host paths outside the workspace or on another drive', () => {
    expect(t.hostToContainer('c:\\Users\\dave_\\Documents')).toBeNull();
    expect(t.hostToContainer('d:\\Users\\dave_\\workspace\\alpha')).toBeNull();
    expect(t.hostToContainer('c:\\Users\\dave_\\workspace2\\alpha')).toBeNull();
    expect(t.hostToContainer('/Users/dave/workspace/alpha')).toBeNull();
  });

  it('round-trips', () => {
    const p = '/workspace/ML-Trading-System/ml-trader';
    expect(t.hostToContainer(t.containerToHost(p)!)).toBe(p);
  });
});

describe('PathTranslator on macOS', () => {
  const t = new PathTranslator('/workspace', '/Users/dave/workspace/_agent-command-center/..');

  it('translates both ways', () => {
    expect(t.containerToHost('/workspace/claude-convos/meal-planner')).toBe('/Users/dave/workspace/claude-convos/meal-planner');
    expect(t.hostToContainer('/Users/dave/workspace/claude-convos/meal-planner')).toBe('/workspace/claude-convos/meal-planner');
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
    expect(hostPathsEqual('c:\\Users\\dave_\\workspace\\x', 'C:/Users/dave_/workspace/x/')).toBe(true);
  });
  it('respects case on posix', () => {
    expect(hostPathsEqual('/Users/dave/x', '/Users/Dave/x')).toBe(false);
    expect(hostPathsEqual('/Users/dave/x/', '/Users/dave/x')).toBe(true);
  });
  it('never equates a Windows path with a posix path', () => {
    expect(hostPathsEqual('c:\\x', '/x')).toBe(false);
  });
});
