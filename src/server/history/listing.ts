// Lists a project's outside conversations (spec section 6.15, items 1, 2, 3a,
// and 4).
//
// 1. Host records come from the host's ~/.claude/projects, mounted read-only.
//    M1's RecordFolderIndex confirms each folder by the cwd inside its records.
// 2. Container records come from the shared claude-code-config volume, which
//    ACC's own container mounts at CLAUDE_CONFIG_DIR. They sit under each
//    container's own path, such as /workspaces/demo. ACC maps that path to a
//    project through the folders that the project's runtime uses.
// 2a. A dev container with a Claude volume of its own has its records copied
//    into ACC's data folder first (devcontainer-records.ts). The caller passes
//    those copies as extra container roots, and they are read the same way.
// 3. ACC's own SDK sessions are left out. ACC knows their session IDs, and
//    their records name the entrypoint `sdk-ts`.
import { readdirSync } from 'node:fs';
import path from 'node:path';
import type { HistoryEntry, HistorySource } from '../../shared/history.js';
import type { Project } from '../../shared/types.js';
import { encodeRecordFolderName, listRecordFiles, RecordFolderIndex } from '../claude-records.js';
import { liveReasons, type LiveProbe } from './live.js';
import { isSdkEntrypoint, summarizeRecord, type RecordSummary } from './records.js';
import type { HistoryStore } from './store.js';

/** The most record files that one list reads. The newest files come first. */
export const MAX_FILES_PER_LIST = 300;

export interface ListedRecord {
  entry: HistoryEntry;
  /** The record's path as ACC's own container sees it. */
  file: string;
  summary: RecordSummary;
}

export interface ListingDeps {
  store: HistoryStore;
  /** The host's ~/.claude/projects, mounted read-only. */
  hostRoot: string;
  /** The projects folder of the claude-code-config volume, as ACC's container sees it. */
  volumeRoot: string;
  /** Every project, for the longest-prefix match of container paths. */
  projects: () => Project[];
  /** The folders that a project uses inside containers. */
  containerFolders: (project: Project) => string[];
  liveProbe?: LiveProbe;
  now?: () => number;
}

export interface ListOptions {
  /** Include records that the Agent SDK wrote. ACC leaves them out by default. */
  includeSdk?: boolean;
  /** Read only the record of this session. Used to find one record quickly. */
  sessionId?: string;
  /** More Claude projects folders that hold container records, such as copies of a dev container's own volume. */
  extraContainerRoots?: string[];
  /** Skip records that last changed before this time, in milliseconds since 1970. */
  sinceMs?: number;
}

function dirNames(root: string): string[] | null {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return null;
  }
}

function within(cwd: string, folder: string): boolean {
  return cwd === folder || cwd.startsWith(folder.endsWith('/') ? folder : `${folder}/`);
}

export class HistoryLister {
  constructor(private readonly d: ListingDeps) {}

  private now(): number {
    return this.d.now ? this.d.now() : Date.now();
  }

  /** Whether each records folder exists. */
  availability(): { hostAvailable: boolean; containerAvailable: boolean } {
    return { hostAvailable: dirNames(this.d.hostRoot) !== null, containerAvailable: dirNames(this.d.volumeRoot) !== null };
  }

  list(project: Project, opts: ListOptions = {}): ListedRecord[] {
    const files: Array<{ source: HistorySource; file: string; mtimeMs: number; owners?: (cwd: string) => Set<number> }> = [];

    // Host records: folders that M1's rule confirms for the project's host path.
    if (project.hostPath) {
      const index = new RecordFolderIndex(this.d.hostRoot);
      for (const folder of index.confirmedFolders(project.hostPath)) {
        for (const f of listRecordFiles(folder)) files.push({ source: 'host', file: f.path, mtimeMs: f.mtimeMs });
      }
    }

    // Container records: folders under the project's container paths.
    let owners: ((cwd: string) => Set<number>) | null = null;
    let prefixes: string[] | null = null;
    for (const root of [this.d.volumeRoot, ...(opts.extraContainerRoots ?? [])]) {
      const names = dirNames(root);
      if (!names) continue;
      owners ??= this.ownersIndex();
      const mine = (prefixes ??= this.d.containerFolders(project).map((f) => encodeRecordFolderName(f)));
      for (const name of names) {
        if (!mine.some((p) => name === p || name.startsWith(`${p}-`))) continue;
        for (const f of listRecordFiles(path.join(root, name))) {
          files.push({ source: 'container', file: f.path, mtimeMs: f.mtimeMs, owners });
        }
      }
    }

    const wanted = opts.sessionId ? `${opts.sessionId}.jsonl` : null;
    const since = opts.sinceMs;
    const candidates = (wanted ? files.filter((f) => path.basename(f.file) === wanted) : files)
      .filter((f) => since === undefined || f.mtimeMs >= since)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_FILES_PER_LIST);

    const known = this.d.store.conversationsBySession();
    const out: ListedRecord[] = [];
    const seen = new Set<string>();
    for (const c of candidates) {
      const summary = summarizeRecord(c.file);
      if (!summary) continue;
      let sharedPath = false;
      if (c.source === 'container') {
        // The cwd inside the record confirms the folder, as in spec section 6.2, item 4.3.
        if (!summary.cwd) continue;
        const who = c.owners!(summary.cwd);
        if (!who.has(project.id)) continue;
        sharedPath = who.size > 1;
      }
      const key = `${c.source}:${summary.sessionId}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const acc = known.get(summary.sessionId);
      // ACC's own sessions are not outside conversations.
      if (acc && acc.origin === 'acc') continue;
      if (!acc && isSdkEntrypoint(summary.entrypoint) && !opts.includeSdk) continue;

      const ageMs = this.now() - summary.mtimeMs;
      const probe = this.d.liveProbe?.(summary.sessionId);
      const reasons = liveReasons({
        ageMs,
        openOutsidePrompts: this.d.store.openOutsidePrompts(summary.sessionId),
        probeReasons: probe ? [probe] : [],
      });
      out.push({
        file: c.file,
        summary,
        entry: {
          key,
          source: c.source,
          sessionId: summary.sessionId,
          firstPrompt: summary.firstPrompt,
          title: summary.title,
          startedAt: summary.startedAt,
          updatedAt: new Date(summary.mtimeMs).toISOString(),
          sizeBytes: summary.sizeBytes,
          cwd: summary.cwd,
          entrypoint: summary.entrypoint,
          live: reasons.length > 0,
          liveReasons: reasons,
          continuedConversationId: acc && acc.origin === 'imported' ? acc.id : null,
          sharedPath,
        },
      });
    }
    return out;
  }

  /**
   * Builds a function that names the projects that own a container path. The
   * project with the longest folder that holds the path wins. Several
   * projects can tie when their containers use the same folder path.
   */
  private ownersIndex(): (cwd: string) => Set<number> {
    const byFolder = new Map<string, Set<number>>();
    for (const p of this.d.projects()) {
      for (const f of this.d.containerFolders(p)) {
        const set = byFolder.get(f) ?? new Set<number>();
        set.add(p.id);
        byFolder.set(f, set);
      }
    }
    const folders = [...byFolder.keys()].sort((a, b) => b.length - a.length);
    return (cwd) => {
      const best = folders.find((f) => within(cwd, f));
      return best ? byFolder.get(best)! : new Set<number>();
    };
  }
}

/**
 * The folders that a project uses inside containers, for mapping container
 * records to the project (spec section 6.15, item 3a).
 *
 * 1. The runtime's recorded project folder, when ACC has started the runtime.
 * 2. Otherwise the default folders: `/workspaces/<slug>` for an ACC container
 *    and `/workspaces/<folder name>` for a repo dev container.
 * 3. The project's path in ACC's own container. Containers that mount the
 *    whole workspace, such as ACC's own dev container, use that path.
 */
export function defaultContainerFolders(
  project: Project,
  runtime: { projectFolder: string | null; workspaceFolder: string | null } | null,
  workspaceDir: string,
): string[] {
  const out = new Set<string>();
  const recorded = runtime?.projectFolder ?? runtime?.workspaceFolder ?? null;
  if (recorded) {
    out.add(recorded);
  } else {
    out.add(`/workspaces/${project.slug}`);
    out.add(`/workspaces/${path.posix.basename(project.relPath)}`);
  }
  out.add(path.posix.join(workspaceDir, project.relPath));
  return [...out].map((f) => (f.length > 1 ? f.replace(/\/+$/, '') : f));
}
