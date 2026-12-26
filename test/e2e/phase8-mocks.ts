// A small in-browser stand-in for the Phase 8 routes (docs/build/phase-8-plan.md,
// "Contracts"). phase8.spec.ts uses it for states that are slow or awkward to
// reach on a real server, such as a check that fails and then passes. It
// keeps its state in memory, so each test starts fresh. A route that it does
// not know goes on to the real server.
import type { Page, Route } from '@playwright/test';
import type { AccountInput, AccountPatch, AccountPrefill, AccountView } from '../../src/shared/account-model.js';
import { KIND_NAMES } from '../../src/shared/account-model.js';
import { READINESS_CHECKS, type OptionalItem, type ReadinessCheck, type ReadinessCheckId, type SetupStatus } from '../../src/shared/setup.js';

const AT = '2026-12-25T09:30:00.000Z';
const CHECKS: Record<ReadinessCheckId, { title: string; pass: string }> = {
  docker: { title: 'Docker', pass: 'ACC reached Docker 29.0.0.' },
  'runner-image': { title: 'Agent base image', pass: 'The image acc-runner:latest is built.' },
  'host-path': { title: 'Host workspace path', pass: 'ACC found the host path C:\\Users\\example\\workspace and proved it with a read-only test container.' },
  workspace: { title: 'Workspace mount', pass: 'ACC can read /workspace.' },
  'claude-binaries': { title: 'Claude binaries', pass: 'The Linux Claude binaries for x64 and arm64 are in place.' },
  provider: { title: 'Model provider', pass: 'The model claude-opus-5-5 answered through the project example-project in global.' },
  'version-control': { title: 'Version control', pass: 'One account passed its check.' },
};

export interface MockState {
  complete: boolean;
  /** What a check finds when it does not pass. A missing entry passes. */
  results: Partial<Record<ReadinessCheckId, { message: string; fix: string }>>;
  /** The checks that have already run. */
  ran: Set<ReadinessCheckId>;
  /** True while ACC builds the agent base image. */
  building: boolean;
  skipped: OptionalItem[];
  accounts: AccountView[];
  prefillAccounts: AccountPrefill[];
  prefillProvider: SetupStatus['prefill']['provider'];
  provider: { projectId: string; region: string; source: string; isPlaceholder: boolean };
  ownerMap: Record<string, string>;
  projects: Record<string, unknown>[];
  /** Every request that changed something, with its body. */
  writes: { method: string; path: string; body: unknown }[];
  /** The account that the add-project previews suggest. */
  suggested: string | null;
  workspaces: { gid: string; name: string }[];
}

export function account(over: Partial<AccountView> & Pick<AccountView, 'id' | 'kind' | 'identifier'>): AccountView {
  const asana = over.kind === 'asana';
  return {
    label: null,
    displayName: over.label ?? over.identifier,
    commitName: asana ? null : 'Test Person',
    commitEmail: asana ? null : 'person@example.invalid',
    settings: null,
    secretConfigured: true,
    readyToCheck: over.secretConfigured ?? true,
    canCopyLogin: over.kind === 'github',
    lastCheck: { ok: true, at: AT, message: `The ${KIND_NAMES[over.kind]} account works.` },
    projects: [],
    createdAt: AT,
    ...over,
  };
}

export function project(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1, slug: 'trip-notes', name: 'trip-notes', relPath: 'trip-notes', kind: 'repo', containerPath: '/workspace/trip-notes', hostPath: null, parentId: null,
    hasDevcontainer: false, hasGit: true, gitRemote: 'https://github.com/octo-club/trip-notes.git', vcAccountId: null, accountProblem: null, asanaAccountId: null, runtime: 'acc',
    containerChoicePending: false, description: 'Notes for a trip.', keywords: [], descriptionLocked: false, indexedAt: AT, indexError: null, storage: 'workspace',
    volumeName: null, phoneAlertsEnabled: false, ...over,
  };
}

const PROVIDER_PREVIEW = {
  kind: 'default',
  provider: { kind: 'default', env: { ANTHROPIC_VERTEX_PROJECT_ID: 'example-project', CLOUD_ML_REGION: 'global' }, model: null },
  detected: null,
  detectedUnknown: false,
  defaultProjectId: 'example-project',
  defaultRegion: 'global',
  sentence: 'Its sessions use the default provider.',
  hints: { own: 'ACC uses the provider that the repo names.', default: 'ACC uses the default provider.', vertex: 'ACC uses the values below.' },
};
const SAVED_PROVIDER = { projectId: 'example-project', region: 'global', source: 'saved', isPlaceholder: false };

export function freshState(over: Partial<MockState> = {}): MockState {
  return {
    complete: false,
    results: { provider: { message: 'No Vertex project ID is saved yet.', fix: 'Type your Vertex project ID and region, then choose Save.' } },
    ran: new Set(),
    building: false,
    skipped: [],
    accounts: [],
    prefillAccounts: [],
    prefillProvider: null,
    provider: { projectId: 'your-gcp-project', region: 'global', source: 'placeholder', isPlaceholder: true },
    ownerMap: {},
    projects: [],
    writes: [],
    suggested: null,
    workspaces: [
      { gid: '1001', name: 'Example University' },
      { gid: '1002', name: 'Example Club' },
    ],
    ...over,
  };
}

/** A fresh instance whose provider step already passed. */
export const providerDone = (over: Partial<MockState> = {}): MockState => freshState({ results: {}, ran: new Set(['provider']), provider: { ...SAVED_PROVIDER }, ...over });

/** An instance whose setup is complete and whose checks all pass. */
export const readyState = (over: Partial<MockState> = {}): MockState =>
  providerDone({ complete: true, ran: new Set(READINESS_CHECKS), accounts: [account({ id: 'gh1', kind: 'github', identifier: 'octo-home', label: 'Personal' })], ...over });

function checks(s: MockState): ReadinessCheck[] {
  return READINESS_CHECKS.map((id) => {
    const base = { id, title: CHECKS[id].title, checkedAt: AT };
    const open = (message: string) => ({ ...base, state: 'unchecked' as const, message, fix: null, checkedAt: null });
    if (id === 'version-control') {
      const ok = s.accounts.find((a) => a.kind !== 'asana' && a.lastCheck?.ok);
      if (ok) return { ...base, state: 'pass', message: `The account ${ok.displayName} passed its check.`, fix: null };
      if (!s.complete) return open('No version-control account is added yet.');
      return { ...base, state: 'fail', message: 'ACC has no version-control account.', fix: 'Add a GitHub, Bitbucket, or NAS account.' };
    }
    if (!s.ran.has(id)) return open('ACC has not run this check yet.');
    if (id === 'runner-image' && s.building) return { ...open('ACC is building the image acc-runner:latest. This takes a few minutes.'), running: true };
    const bad = s.results[id];
    return bad ? { ...base, state: 'fail', ...bad } : { ...base, state: 'pass', message: CHECKS[id].pass, fix: null };
  });
}

export function mockStatus(s: MockState): SetupStatus {
  const list = checks(s);
  return {
    complete: s.complete,
    ready: list.every((c) => c.state === 'pass'),
    checks: list,
    skipped: s.skipped,
    prefill: {
      provider: s.provider.source === 'saved' ? null : s.prefillProvider,
      accounts: s.prefillAccounts.filter((p) => !s.accounts.some((a) => a.kind === p.kind && a.identifier === p.fields.login)),
    },
  };
}

function notReady(s: MockState) {
  const failing = checks(s).filter((c) => c.state !== 'pass');
  return failing.length ? { error: `ACC can't add a project yet. These checks do not pass: ${failing.map((c) => c.title).join(', ')}.`, code: 'setup-not-ready', failing } : null;
}

const named = (a: AccountView): AccountView => ({
  ...a,
  displayName: a.label ?? ((a.kind === 'asana' ? (a.settings as { workspaceName: string | null }).workspaceName : null) || a.identifier || 'New Asana account'),
});

/** Installs the mock before page.goto(). A test may change the state later. */
export async function mockPhase8(page: Page, s: MockState): Promise<MockState> {
  let seq = 0;
  await page.route(/\/api\//, async (route: Route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    const m = req.method();
    const body = (req.postData() ? req.postDataJSON() : null) as Record<string, unknown> | null;
    const reply = (json: unknown, code = 200) => route.fulfill({ status: code, json });
    if (m !== 'GET' && !/\/(check|preview)$/.test(p)) s.writes.push({ method: m, path: p, body });

    // ---- Setup
    if (p === '/api/setup/status') return reply(mockStatus(s));
    if (p === '/api/setup/check') {
      for (const id of (body?.checks as ReadinessCheckId[] | undefined) ?? READINESS_CHECKS) s.ran.add(id);
      return reply(mockStatus(s));
    }
    if (p === '/api/setup/skip') {
      s.skipped = s.skipped.filter((i) => i !== body!.item);
      if (body!.skipped) s.skipped.push(body!.item as OptionalItem);
      return reply(mockStatus(s));
    }
    if (p === '/api/setup/complete') {
      const no = notReady(s);
      if (no) return reply(no, 409);
      s.complete = true;
      return reply(mockStatus(s));
    }
    if (p === '/api/settings/provider') {
      if (m === 'PUT') {
        s.provider = { ...SAVED_PROVIDER, projectId: String(body!.projectId), region: String(body!.region) };
        delete s.results.provider;
      }
      return reply({ kind: 'vertex', ...s.provider, changes: [] });
    }
    if (p === '/api/settings/push' && m === 'GET') {
      return reply({
        settings: { serverUrl: 'https://ntfy.sh', topicConfigured: false, topicLast3: null, tokenConfigured: false, enabled: false, delayMinutes: 2, noProjectNames: false, savedAt: null, lastTest: null },
      });
    }
    if (p === '/api/projects' && m === 'GET') return reply({ projects: s.projects });

    // ---- Accounts
    if (p === '/api/accounts/owner-map') {
      if (m === 'PUT') s.ownerMap = body!.ownerMap as Record<string, string>;
      return reply({ ownerMap: s.ownerMap });
    }
    if (p === '/api/accounts' && m === 'GET') return reply({ accounts: s.accounts });
    if (p === '/api/accounts' && m === 'POST') {
      const i = body as unknown as AccountInput;
      const base = { id: `new${++seq}`, kind: i.kind, label: i.label ?? null, lastCheck: null };
      const made = named(
        i.kind === 'github'
          ? account({ ...base, identifier: i.login, secretConfigured: false })
          : i.kind === 'bitbucket'
            ? account({ ...base, identifier: 'octo-bb', settings: { email: i.email, workspace: i.workspace, projectKey: i.projectKey ?? null } })
            : i.kind === 'nas'
              ? account({ ...base, identifier: `${i.user}@${i.host}:${i.port}`, secretConfigured: false, settings: { host: i.host, user: i.user, port: i.port, basePath: i.basePath } })
              : account({ ...base, identifier: '', settings: { workspaceGid: null, workspaceName: null } }),
      );
      s.accounts.push(made);
      return reply({ account: made, ...(i.kind === 'asana' ? { workspaces: s.workspaces } : {}) });
    }
    const one = /^\/api\/accounts\/([^/]+)(?:\/([\w-]+))?$/.exec(p);
    if (one) {
      const at = s.accounts.findIndex((a) => a.id === one[1]);
      const a = s.accounts[at];
      if (!a) return reply({ error: 'ACC has no such account.' }, 404);
      const put = (next: AccountView) => {
        s.accounts[at] = named(next);
        return reply({ account: s.accounts[at], ...(next.kind === 'asana' ? { workspaces: s.workspaces } : {}) });
      };
      const key = (exists: boolean) => ({ exists, privateKeyPath: 'x', publicKey: exists ? 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample acc' : null, fingerprint: null });
      switch (`${m} ${one[2] ?? ''}`) {
        case 'PATCH ': {
          const b = body as AccountPatch;
          const next = { ...a, ...('label' in b ? { label: b.label || null } : {}) };
          const w = s.workspaces.find((x) => x.gid === b.workspaceGid);
          if (w) Object.assign(next, { settings: { workspaceGid: w.gid, workspaceName: w.name }, identifier: w.gid });
          return put(next);
        }
        case 'POST check':
          return put({
            ...a,
            lastCheck: a.secretConfigured ? { ok: true, at: AT, message: `The ${KIND_NAMES[a.kind]} account works.` } : { ok: false, at: AT, message: 'The account has no login yet.' },
          });
        case 'GET removal':
          return reply({
            account: a,
            actions: [`ACC deletes the account ${a.displayName}.`, `Docker deletes the volume acc-gh-${a.id}, which holds only this account's login.`],
            problems: a.projects.length ? [`${a.projects.length} project uses this account: ${a.projects.map((x) => x.name).join(', ')}.`] : [],
            planKey: 'remove-1',
          });
        case 'DELETE ':
          s.accounts.splice(at, 1);
          return reply({ removed: true });
        case 'GET fill':
          return reply({
            accountId: a.id,
            volume: `acc-gh-${a.id}`,
            actions: [`Docker creates the volume acc-gh-${a.id}.`, `A throwaway container signs in as ${a.identifier} and exits.`],
            warnings: ['The sign-in contacts GitHub to check the token.'],
            problems: [],
            planKey: 'fill-1',
          });
        case 'POST fill':
          return put({ ...a, secretConfigured: true, readyToCheck: true });
        case 'GET nas-key':
          return reply(key(a.secretConfigured));
        case 'POST nas-key':
          s.accounts[at] = { ...a, secretConfigured: true };
          return reply(key(true));
        case 'GET host-key':
          return reply({
            status: 'no-key', ok: false, message: 'ACC has not trusted a host key for this NAS yet. It currently offers ssh-ed25519 SHA256:example.', pinned: null,
            scanned: { keyType: 'ssh-ed25519', fingerprint: 'SHA256:example', line: 'x' },
          });
        case 'POST host-key':
          s.accounts[at] = { ...a, readyToCheck: true };
          return reply({ status: 'match', ok: true, message: 'ACC now trusts the NAS host key: ssh-ed25519 SHA256:example.', pinned: null, scanned: null });
      }
    }

    // ---- Adding a project
    if (p === '/api/projects/add/status') {
      return reply({ status: { workspaceMounted: true, workspaceDir: '/workspace', hostWorkspaceDir: 'C:\\Users\\example\\workspace', dockerEnabled: true } });
    }
    if (p === '/api/projects/add/clone/preview') {
      const url = String(body!.url);
      return reply({
        preview: {
          url, provider: 'github', host: 'github.com', vcAccountId: body!.vcAccountId, asanaAccountId: body!.asanaAccountId, suggestedVcAccountId: s.suggested,
          remoteKind: { kind: 'github', supported: true }, slug: 'trip-notes',
          place: { volume: 'acc-project-trip-notes', workFolder: '/project', container: 'acc-trip-notes' }, command: ['git', 'clone', url], image: 'acc-runner:latest',
          credentials: 'The clone uses only this account.', contacts: 'The clone contacts github.com.', actions: ['Docker creates the volume.'], warnings: [], problems: [],
          modelProvider: PROVIDER_PREVIEW, planKey: 'c1',
        },
      });
    }
    if (p === '/api/projects/add/clone') {
      const no = notReady(s);
      if (no) return reply(no, 409);
      const made = project({ id: 7, vcAccountId: body!.vcAccountId, asanaAccountId: body!.asanaAccountId });
      s.projects.push(made);
      return reply({ result: { ok: true, project: made, messages: ['ACC cloned the repo into its own volume.'] } });
    }
    return route.fallback();
  });
  return s;
}
