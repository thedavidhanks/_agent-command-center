// Tests for the clone URL check of milestone M19. ACC accepts only https,
// ssh://, and the git@host:path form, and it refuses anything that git could
// read as an option or as a command-running transport.
import { describe, expect, it } from 'vitest';
import { cloneFolderName, parseCloneUrl, providerOf } from '../src/server/add-project/clone-url.js';

const NAS = '192.0.2.10';
const parse = (url: string) => parseCloneUrl(url, { nasHosts: [NAS] });
const ok = (url: string) => {
  const r = parse(url);
  if (!r.ok) throw new Error(`refused ${url}: ${r.problem}`);
  return r.parsed;
};
const refused = (url: string) => {
  const r = parse(url);
  if (r.ok) throw new Error(`accepted ${url}`);
  return r.problem;
};

describe('parseCloneUrl', () => {
  it('accepts an https URL and reads the owner, repo, and provider', () => {
    const p = ok('https://github.com/octo-home/demo.git');
    expect(p).toMatchObject({ scheme: 'https', host: 'github.com', owner: 'octo-home', repoName: 'demo', provider: 'github', url: 'https://github.com/octo-home/demo.git' });
  });

  it('removes the user name from an https URL', () => {
    const p = ok('https://someone@bitbucket.org/acme-team/widgets.git');
    expect(p.url).toBe('https://bitbucket.org/acme-team/widgets.git');
    expect(p.user).toBe('someone');
    expect(p.provider).toBe('bitbucket');
    expect(p.owner).toBe('acme-team');
  });

  it('accepts ssh:// URLs with a port and keeps the user', () => {
    const p = ok(`ssh://gituser@${NAS}:2222/volume1/git/notes.git`);
    expect(p).toMatchObject({ scheme: 'ssh', port: 2222, user: 'gituser', provider: 'nas', repoName: 'notes' });
    expect(p.url).toBe(`ssh://gituser@${NAS}:2222/volume1/git/notes.git`);
  });

  it('accepts the git@host:path form as ssh', () => {
    const p = ok('git@git.example.invalid:octo-office/portal.git');
    expect(p).toMatchObject({ scheme: 'ssh', host: 'git.example.invalid', owner: 'octo-office', repoName: 'portal', url: 'git@git.example.invalid:octo-office/portal.git', convertedFromSsh: false });
  });

  it('turns every SSH address of GitHub and Bitbucket into https (Phase 8 spec section 2, item 16)', () => {
    const forms: [string, string][] = [
      ['ssh://ssh.bitbucket.org:acme-team/widgets.git', 'https://bitbucket.org/acme-team/widgets.git'],
      ['ssh://git@bitbucket.org/acme-team/widgets.git', 'https://bitbucket.org/acme-team/widgets.git'],
      ['ssh://git@altssh.bitbucket.org:443/acme-team/widgets.git', 'https://bitbucket.org/acme-team/widgets.git'],
      ['git@bitbucket.org:acme-team/widgets.git', 'https://bitbucket.org/acme-team/widgets.git'],
      ['ssh.bitbucket.org:acme-team/widgets.git', 'https://bitbucket.org/acme-team/widgets.git'],
      ['git@GitHub.com:octo-home/demo', 'https://github.com/octo-home/demo'],
      ['git@github.com-work:octo-home/demo.git', 'https://github.com/octo-home/demo.git'],
      ['ssh://git@ssh.github.com:443/octo-home/demo.git', 'https://github.com/octo-home/demo.git'],
    ];
    for (const [from, to] of forms) {
      expect(ok(from), from).toMatchObject({ url: to, scheme: 'https', port: null, owner: to.split('/')[3], convertedFromSsh: true });
    }
    expect(ok('https://github.com/octo-home/demo.git').convertedFromSsh).toBe(false);
  });

  it('never converts another host, and still checks a converted address', () => {
    expect(ok(`ssh://gituser@${NAS}/volume1/git/notes.git`).scheme).toBe('ssh');
    expect(ok('git@bitbucket.org.example.invalid:a/b.git').host).toBe('bitbucket.org.example.invalid');
    expect(refused('ssh://git.example.invalid:team/b.git')).toMatch(/could not read/);
    expect(refused('ssh://git:secret@bitbucket.org/a/b.git')).toMatch(/password/);
    expect(refused('git@bitbucket.org:a/../b.git')).toMatch(/path part/);
    expect(refused('git@bitbucket.org:a/b.git?x=1')).toMatch(/query/);
  });

  it('refuses a URL that starts with "-"', () => {
    expect(refused('--upload-pack=touch')).toMatch(/option/);
    expect(refused('-uhttps://github.com/a/b.git')).toMatch(/option/);
  });

  it('refuses transport helpers such as ext:: and fd::', () => {
    expect(refused('ext::sh -c touch% /tmp/pwned')).toMatch(/space|transport/);
    expect(refused('ext::sh')).toMatch(/transport/);
    expect(refused('fd::17')).toMatch(/transport/);
  });

  it('refuses file, git, and http URLs and local paths', () => {
    for (const u of ['file:///tmp/repo.git', 'git://github.com/a/b.git', 'http://github.com/a/b.git', '/tmp/repo.git', './repo', 'C:\\repos\\x.git', 'github.com/a/b']) {
      expect(refused(u)).toBeTruthy();
    }
  });

  it('refuses a password or a token in the URL', () => {
    expect(refused('https://user:secret-token@github.com/a/b.git')).toMatch(/password|token/);
  });

  it('refuses a query or a fragment', () => {
    expect(refused('https://github.com/a/b.git?x=1')).toMatch(/query/);
    expect(refused('https://github.com/a/b.git#main')).toMatch(/query|fragment/);
  });

  it('refuses path parts that start with "-" and odd characters', () => {
    expect(refused('https://github.com/a/-b.git')).toMatch(/"-"/);
    expect(refused('git@github.com:-oops/b.git')).toMatch(/"-"/);
    expect(refused('git@github.com:a/b;rm.git')).toBeTruthy();
    expect(refused('https://github.com/a/../b.git')).toBeTruthy();
  });

  it('refuses spaces and control characters', () => {
    expect(refused('https://github.com/a/b.git\n--upload-pack=x')).toMatch(/control|space/);
    expect(refused('https://github.com/a/b c.git')).toMatch(/space/);
    expect(refused('')).toMatch(/Type/);
  });

  it('refuses a URL without a repo path', () => {
    expect(refused('https://github.com/')).toBeTruthy();
  });
});

describe('providerOf', () => {
  it('names GitHub, Bitbucket, the NAS, and other hosts', () => {
    expect(providerOf('GitHub.com', [NAS])).toBe('github');
    expect(providerOf('bitbucket.org', [NAS])).toBe('bitbucket');
    expect(providerOf(NAS, ['other.example.invalid', NAS])).toBe('nas');
    expect(providerOf('git.example.invalid', [NAS])).toBe('other');
    expect(providerOf(NAS, [])).toBe('other');
  });
});

describe('cloneFolderName', () => {
  it('makes a safe folder name from the repo name', () => {
    expect(cloneFolderName('demo')).toBe('demo');
    expect(cloneFolderName('my repo!')).toBe('my-repo');
    expect(cloneFolderName('.hidden')).toBe('hidden');
    expect(cloneFolderName('---')).toBe('project');
  });
});
