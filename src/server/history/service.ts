// Host conversations and the VS Code handoff (spec sections 6.15, 6.16,
// item 2, and 6.19, item 2).
//
// 1. `list` shows a project's outside conversations from the host's records,
//    from the shared claude-code-config volume, and from copies of a dev
//    container's own Claude volume (spec section 6.15, item 3b).
// 2. `continue` brings one of them into ACC. A host record is copied into the
//    runtime's Claude storage. A dev container record that the runtime
//    already sees is resumed in place. Its messages go into the messages
//    table, and the session manager resumes the same session ID.
// 3. `handOff` ends ACC's Claude process and returns a vscode:// link and the
//    command `claude --resume <sessionId>`.
// 4. `bringBack` reads the part of the record that VS Code added, stores those
//    messages, and makes the conversation ACC's again.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { EventBus } from '../../shared/events.js';
import type { HistoryList, HistorySource, LiveWarning, OutsideList, OutsideSummary, OutsideTranscript, VscodeHandoff, VscodeLink } from '../../shared/history.js';
import type { Conversation, ConversationMessage, ConversationState } from '../../shared/sessions.js';
import type { Project } from '../../shared/types.js';
import type { Db } from '../db/index.js';
import type { ProjectsStore } from '../projects-store.js';
import { CONTAINER_BIN_DIR, readSdkManifest } from '../sessions/binary.js';
import type { DockerClient } from '../sessions/docker.js';
import { ACC_RUN_ORIGINS, runtimeCwd, type SessionManager } from '../sessions/manager.js';
import type { RuntimeHandle, RuntimeProvider } from '../sessions/runtime-port.js';
import type { DevcontainerRecordMirror } from './devcontainer-records.js';
import { HistoryLister, defaultContainerFolders, type ListedRecord } from './listing.js';
import { liveReasons, type LiveProbe } from './live.js';
import { completeLines, isSessionId, readRecordTail, readRecordWindow, recordLinesToMessages } from './records.js';
import { dockerShell, RuntimeClaudeStorage } from './runtime-storage.js';
import { HistoryStore } from './store.js';
import { attachedContainerLink, devContainerLink } from './vscode-links.js';

export class HistoryError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface HistoryServiceOptions {
  db: Db;
  bus: EventBus;
  projects: ProjectsStore;
  sessions: SessionManager;
  /** The same runtime provider that the session manager uses. */
  runtime: RuntimeProvider;
  /** Runs commands in runtimes. Defaults to the session manager's docker client in the context. */
  docker: DockerClient;
  /** The host's ~/.claude/projects, mounted read-only (spec section 6.15, item 1). */
  hostRoot: string;
  /** The claude-code-config volume's projects folder in ACC's own container (spec section 6.15, item 3a). */
  volumeRoot: string;
  workspaceDir: string;
  /** The runtime folders that M2 recorded for a project. */
  runtimeFolders?: (projectId: number) => { projectFolder: string | null; workspaceFolder: string | null } | null;
  /** Copies records out of dev containers that keep their own Claude volume (spec section 6.15, item 3b). */
  devcontainerRecords?: DevcontainerRecordMirror | null;
  /** M10's hook point for sessions whose hook is waiting (spec section 6.15, item 4). */
  liveProbe?: LiveProbe;
  /** Replaces the runtime storage, for tests. */
  storageFor?: (handle: RuntimeHandle) => RuntimeClaudeStorage;
  /** The path of ACC's Claude binary inside a runtime, for the fallback resume command. */
  claudeBinaryPath?: string;
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface ContinueInput {
  source: HistorySource;
  sessionId: string;
  /** Dave confirmed that he wants to continue a live conversation. */
  confirmLive?: boolean;
  /** A first message. Without it, the next message that Dave sends resumes the session. */
  message?: string | null;
}

export interface ContinueResult {
  conversation: Conversation;
  alreadyContinued: boolean;
  imported: number;
  copied: boolean;
  runtimeRecordPath: string | null;
}

export interface HandOffInput {
  /** `wait` waits for the reply in progress. `stop` stops it (spec section 6.15, item 6.1). */
  whenBusy?: 'wait' | 'stop';
  /** How long `wait` waits. */
  waitSeconds?: number;
}

export interface BringBackInput {
  /** Dave confirmed that the conversation is closed in VS Code. */
  confirmLive?: boolean;
  message?: string | null;
}

export interface BringBackResult {
  conversation: Conversation;
  imported: number;
}

const BUSY: ConversationState[] = ['running', 'waiting'];

/** How far back Home lists outside conversations. Dave decided on 7 days on 2026-12-30 (spec section 6.16, item 1.7). */
export const OUTSIDE_DAYS = 7;
/** The most messages that one read-only transcript returns. The newest ones are kept. */
export const MAX_TRANSCRIPT_MESSAGES = 3000;
/** The most bytes that one read-only transcript reads from the end of a record. */
export const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
/** How old a dev container copy may be for Home's list. Home asks every 30 seconds. */
export const RECENT_COPY_MAX_AGE_MS = 2 * 60_000;

export class HistoryService {
  readonly store: HistoryStore;
  readonly lister: HistoryLister;
  private readonly inFlight = new Set<string>();
  private readonly log: (msg: string, extra?: Record<string, unknown>) => void;

  constructor(private readonly o: HistoryServiceOptions) {
    this.store = new HistoryStore(o.db);
    this.log = o.log ?? (() => {});
    this.lister = new HistoryLister({
      store: this.store,
      hostRoot: o.hostRoot,
      volumeRoot: o.volumeRoot,
      projects: () => o.projects.list(),
      containerFolders: (p) => this.containerFolders(p),
      liveProbe: o.liveProbe,
      now: o.now,
    });
  }

  private now(): number {
    return this.o.now ? this.o.now() : Date.now();
  }

  /**
   * The folders that a project uses inside containers. A nested project also
   * sits inside its parent's container, under the parent's folder.
   */
  containerFolders(project: Project, depth = 0): string[] {
    const own = defaultContainerFolders(project, this.o.runtimeFolders?.(project.id) ?? null, this.o.workspaceDir);
    const parent = project.parentId !== null && depth < 5 ? this.o.projects.get(project.parentId) : null;
    if (!parent) return own;
    const rel = path.posix.relative(parent.relPath, project.relPath);
    if (!rel || rel.startsWith('..')) return own;
    const inherited = this.containerFolders(parent, depth + 1).map((f) => path.posix.join(f, rel));
    return [...new Set([...own, ...inherited])];
  }

  private project(projectId: number): Project {
    const p = this.o.projects.get(projectId);
    if (!p) throw new HistoryError(404, 'Project not found');
    return p;
  }

  private storage(handle: RuntimeHandle): RuntimeClaudeStorage {
    return this.o.storageFor ? this.o.storageFor(handle) : new RuntimeClaudeStorage(dockerShell(this.o.docker, handle));
  }

  private async ensureRuntime(projectId: number): Promise<RuntimeHandle> {
    try {
      return await this.o.runtime.ensureRunning(projectId);
    } catch (err) {
      const hint = (err as { hint?: unknown }).hint;
      throw new HistoryError(503, `ACC could not start the project's runtime: ${errorText(err)}`, typeof hint === 'string' ? { hint } : {});
    }
  }

  private guard<T>(key: string, fn: () => Promise<T>): Promise<T> {
    if (this.inFlight.has(key)) return Promise.reject(new HistoryError(409, 'ACC is already working on this conversation. Try again in a moment.'));
    this.inFlight.add(key);
    return fn().finally(() => this.inFlight.delete(key));
  }

  // -------------------------------------------------------------------------
  // Listing (spec section 6.15, items 2 and 3a)

  async list(projectId: number, opts: { includeSdk?: boolean } = {}): Promise<HistoryList> {
    const project = this.project(projectId);
    const extraContainerRoots = await this.devcontainerRoots(project);
    const records = this.lister.list(project, { ...opts, extraContainerRoots });
    return { projectId, ...this.lister.availability(), conversations: records.map((r) => r.entry) };
  }

  /**
   * Recent outside conversations in every project, for Home (spec section
   * 6.16, item 1.7). A record that Dave already continued in ACC is left out,
   * because its ACC conversation shows instead.
   */
  async recent(days = OUTSIDE_DAYS): Promise<OutsideList> {
    const sinceMs = this.now() - days * 86_400_000;
    const out: OutsideSummary[] = [];
    // Two projects can share a folder path inside their containers. Their shared record shows once.
    const seen = new Set<string>();
    for (const project of this.o.projects.list()) {
      let records: ListedRecord[];
      try {
        // Home asks often, so a dev container copy may be a few minutes old.
        const extraContainerRoots = await this.devcontainerRoots(project, false, RECENT_COPY_MAX_AGE_MS);
        records = this.lister.list(project, { extraContainerRoots, sinceMs });
      } catch (err) {
        this.log('could not list outside conversations', { projectId: project.id, error: errorText(err) });
        continue;
      }
      for (const r of records) {
        if (r.entry.continuedConversationId !== null || seen.has(r.entry.key)) continue;
        seen.add(r.entry.key);
        out.push(this.outsideSummary(project, r));
      }
    }
    out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { days, conversations: out };
  }

  private outsideSummary(project: Project, r: ListedRecord): OutsideSummary {
    const tail = readRecordTail(r.file);
    return {
      ...r.entry,
      title: r.entry.title ?? tail.title,
      projectId: project.id,
      projectName: project.name,
      latest: tail.latest,
      openPromptIds: this.store.openOutsidePromptIds(r.entry.sessionId),
    };
  }

  /** One outside conversation's messages, read-only (spec section 6.16, item 1.7). */
  async transcript(projectId: number, source: HistorySource, sessionId: string): Promise<OutsideTranscript> {
    if (!isSessionId(sessionId)) throw new HistoryError(400, 'The session ID has an unexpected form.');
    const project = this.project(projectId);
    const extraContainerRoots = source === 'container' ? await this.devcontainerRoots(project) : [];
    const listed = this.lister.list(project, { includeSdk: true, sessionId, extraContainerRoots }).find((r) => r.entry.source === source);
    if (!listed) throw new HistoryError(404, 'ACC found no conversation record with this session ID for this project.');
    let window: { text: string; start: number };
    try {
      window = readRecordWindow(listed.file, MAX_TRANSCRIPT_BYTES);
    } catch (err) {
      throw new HistoryError(404, `ACC could not read the conversation record: ${errorText(err)}`);
    }
    // Each message's ID is the byte offset of its line plus one. The ID stays
    // the same when the record grows, so the chat keeps its entries.
    const all: ConversationMessage[] = [];
    let offset = window.start;
    // Every line counts toward the offset, blank ones too. The last piece is unfinished, so it is left out.
    const pieces = window.text.split('\n');
    pieces.pop();
    for (const line of pieces) {
      const id = offset + 1;
      offset += Buffer.byteLength(line, 'utf8') + 1;
      if (line.length === 0) continue;
      for (const m of recordLinesToMessages([line], source)) {
        const at = (m.content as { acc_import?: { timestamp?: unknown } }).acc_import?.timestamp;
        all.push({
          id,
          conversationId: 0,
          seq: all.length + 1,
          origin: m.origin,
          type: m.type,
          subtype: m.subtype,
          parentToolUseId: null,
          content: m.content,
          createdAt: typeof at === 'string' ? at : listed.entry.updatedAt,
        });
      }
    }
    const truncated = window.start > 0 || all.length > MAX_TRANSCRIPT_MESSAGES;
    const messages = all.length > MAX_TRANSCRIPT_MESSAGES ? all.slice(-MAX_TRANSCRIPT_MESSAGES) : all;
    return { entry: this.outsideSummary(project, listed), messages, truncated };
  }

  /** The cached copies of the project's dev container Claude volumes (spec section 6.15, item 3b). */
  private async devcontainerRoots(project: Project, wait = false, maxAgeMs?: number): Promise<string[]> {
    if (!this.o.devcontainerRecords) return [];
    try {
      return await this.o.devcontainerRecords.refresh(project, { wait, ...(maxAgeMs !== undefined ? { maxAgeMs } : {}) });
    } catch (err) {
      this.log('could not read dev container conversation records', { projectId: project.id, error: errorText(err) });
      return [];
    }
  }


  // -------------------------------------------------------------------------
  // Continuing a conversation (spec section 6.15, items 3, 3a, and 4)

  continue(projectId: number, input: ContinueInput): Promise<ContinueResult> {
    if (!isSessionId(input.sessionId)) return Promise.reject(new HistoryError(400, 'The session ID has an unexpected form.'));
    return this.guard(`session:${input.sessionId}`, () => this.continueNow(projectId, input));
  }

  private async continueNow(projectId: number, input: ContinueInput): Promise<ContinueResult> {
    const project = this.project(projectId);
    const existing = this.store.conversationForSession(input.sessionId);
    if (existing) {
      if (existing.origin === 'imported') {
        return {
          conversation: this.o.sessions.get(existing.id)!,
          alreadyContinued: true,
          imported: 0,
          copied: false,
          runtimeRecordPath: this.store.get(existing.id)?.runtimeRecordPath ?? null,
        };
      }
      throw new HistoryError(409, 'This session already belongs to a conversation in ACC.', { conversationId: existing.id });
    }

    const extraContainerRoots = input.source === 'container' ? await this.devcontainerRoots(project, true) : [];
    const listed = this.lister
      .list(project, { includeSdk: true, sessionId: input.sessionId, extraContainerRoots })
      .find((r) => r.entry.source === input.source);
    if (!listed) throw new HistoryError(404, 'ACC found no conversation record with this session ID for this project.');
    if (listed.entry.live && !input.confirmLive) throw liveError(listed.entry.liveReasons, 'continue');

    const handle = await this.ensureRuntime(project.id);
    // A conversation without a task works in the runtime's project folder,
    // as the session manager computes it (spec section 6.6).
    const cwd = runtimeCwd(handle, '');
    const storage = this.storage(handle);

    // Claude Code 2.1.357 finds a session by its ID in any record folder
    // (tested on 2026-12-23). A record that the runtime already holds is
    // therefore resumed in place, as spec section 6.15, item 3a, asks.
    let runtimePath: string;
    let copied = false;
    let text: string;
    const found = await storage.findSession(input.sessionId);
    if (found.length > 0) {
      runtimePath = found[0]!;
      text = await storage.readFrom(runtimePath, 0);
    } else {
      // The host copy stays unchanged (spec section 6.15, item 3). ACC reads it
      // here and writes the copy from inside the runtime.
      text = readFileSync(listed.file, 'utf8');
      runtimePath = await storage.writeRecord(await storage.folderFor(cwd), input.sessionId, text);
      copied = true;
    }

    const { lines, consumedBytes } = completeLines(text);
    const messages = recordLinesToMessages(lines, input.source);
    const summary = listed.summary;
    const title = summary.title ?? (summary.firstPrompt ? titleFrom(summary.firstPrompt) : null);

    let conversationId: number;
    try {
      conversationId = this.store.transaction(() => {
        const id = this.store.createImported({
          projectId: project.id,
          sessionId: input.sessionId,
          cwd,
          runtimeContainer: handle.container,
          title,
          firstPrompt: summary.firstPrompt,
        });
        this.store.upsert({ conversationId: id, source: input.source, sessionId: input.sessionId, sourcePath: listed.file, runtimeRecordPath: runtimePath, copied });
        for (const m of messages) {
          this.o.sessions.store.appendMessage({
            conversationId: id,
            origin: m.origin,
            type: m.type,
            subtype: m.subtype,
            sdkUuid: m.sdkUuid,
            content: m.content,
          });
        }
        this.store.markRead(id, { recordOffset: consumedBytes, addedMessages: messages.length });
        const where = input.source === 'host' ? "the host's conversation records" : 'the dev container conversation records';
        const how = copied
          ? `ACC copied the record into the runtime at ${runtimePath}. The original copy stays unchanged.`
          : `The runtime already holds the record at ${runtimePath}, so ACC resumes it there without a copy.`;
        this.o.sessions.store.appendMessage({
          conversationId: id,
          origin: 'acc',
          type: 'acc_note',
          content: { text: `ACC continued this conversation from ${where}. ${how} ACC imported ${messages.length} earlier messages.` },
        });
        return id;
      });
    } catch (err) {
      if (/UNIQUE/.test(errorText(err))) throw new HistoryError(409, 'This session already belongs to a conversation in ACC.');
      throw err;
    }

    const conversation = this.o.sessions.get(conversationId)!;
    this.o.bus.publish('conversation.created', { conversation });
    this.o.bus.publish('conversation.history_imported', { conversationId, count: messages.length, source: input.source });
    this.log('continued an outside conversation', { conversationId, source: input.source, copied, runtimePath });
    if (input.message?.trim()) this.o.sessions.send(conversationId, input.message);
    return { conversation: this.o.sessions.get(conversationId)!, alreadyContinued: false, imported: messages.length, copied, runtimeRecordPath: runtimePath };
  }

  // -------------------------------------------------------------------------
  // Continue in VS Code (spec section 6.15, items 5 to 8)

  handOff(conversationId: number, input: HandOffInput = {}): Promise<VscodeHandoff> {
    return this.guard(`conversation:${conversationId}`, () => this.handOffNow(conversationId, input));
  }

  /** The link and commands from the last handoff, while the conversation is in VS Code. */
  handoffInfo(conversationId: number): VscodeHandoff | null {
    const conversation = this.o.sessions.get(conversationId);
    if (!conversation) throw new HistoryError(404, 'Conversation not found');
    const rec = this.store.get(conversationId);
    if (conversation.state !== 'in_vscode' || !rec?.vscodeLinkJson) return null;
    const saved = JSON.parse(rec.vscodeLinkJson) as Omit<VscodeHandoff, 'conversation'>;
    return { conversation, ...saved };
  }

  private async handOffNow(id: number, input: HandOffInput): Promise<VscodeHandoff> {
    const c = this.o.sessions.get(id);
    if (!c) throw new HistoryError(404, 'Conversation not found');
    if (!ACC_RUN_ORIGINS.has(c.origin)) throw new HistoryError(409, 'Only conversations that ACC runs can move to VS Code.');
    if (!c.sdkSessionId) throw new HistoryError(409, 'The conversation has no Claude session yet. Send a first message before you move it to VS Code.');
    if (c.state === 'in_vscode') {
      const info = this.handoffInfo(id);
      if (info) return info;
    }
    const project = this.project(c.projectId);

    // 1. Wait for the reply in progress, or stop it (item 6.1).
    if (BUSY.includes(c.state)) {
      if (input.whenBusy === 'stop') {
        await this.o.sessions.stop(id);
      } else if (c.state === 'waiting') {
        throw new HistoryError(409, 'The agent is waiting for an answer. Answer the prompt, or stop the reply, before you move the conversation to VS Code.', {
          code: 'prompt_open',
        });
      } else {
        const ok = await this.waitForReply(id, Math.min(Math.max(input.waitSeconds ?? 600, 0), 1800) * 1000);
        if (!ok) {
          throw new HistoryError(409, 'The agent is still replying. Wait for the reply to finish, or stop it, before you move the conversation to VS Code.', {
            code: 'reply_in_progress',
          });
        }
      }
    }

    // 2. End ACC's Claude process. The state becomes "in VS Code" (item 6.2).
    await this.o.sessions.close(id);
    this.o.sessions.setInVscode(id, true);

    try {
      const handle = await this.ensureRuntime(c.projectId);
      if (c.taskId !== null) await this.o.sessions.prepareWorktree(id, c.taskId, handle);
      const folder = c.cwd ?? handle.workdir;
      const storage = this.storage(handle);
      const sessionId = c.sdkSessionId;
      const rec = this.store.get(id);
      const paths = await storage.findSession(sessionId);
      const expected = await storage.folderFor(folder);
      const recordPath =
        (rec?.runtimeRecordPath && paths.includes(rec.runtimeRecordPath) ? rec.runtimeRecordPath : null) ??
        paths.find((p) => p.startsWith(`${expected}/`)) ??
        paths[0] ??
        null;
      const stat = recordPath ? await storage.stat(recordPath) : null;

      // 3. The vscode:// link (item 6.3) and 4. the resume command (item 6.4).
      const vscode = this.linkFor(project, handle, folder);
      const resumeCommand = `claude --resume ${sessionId}`;
      const resumeCommandFallback = (await storage.hasClaudeCommand()) ? null : `${this.claudeBinaryPath()} --resume ${sessionId}`;
      const saved = { vscode, resumeCommand, resumeCommandFallback };

      this.store.upsert({ conversationId: id, source: rec?.source ?? 'acc', sessionId, runtimeRecordPath: recordPath });
      this.store.markHandedOff(id, { runtimeRecordPath: recordPath, recordOffset: stat?.sizeBytes ?? 0, vscodeLinkJson: JSON.stringify(saved) });
      this.note(id, 'ACC ended its Claude process and handed this conversation to VS Code. Press "Bring back to ACC" when you are done there.');
      return { conversation: this.o.sessions.get(id)!, ...saved };
    } catch (err) {
      // The conversation stays usable in ACC when the handoff fails.
      this.o.sessions.setInVscode(id, false);
      throw err;
    }
  }

  private linkFor(project: Project, handle: RuntimeHandle, folder: string): VscodeLink {
    if (handle.kind === 'devcontainer') {
      if (!project.hostPath) {
        throw new HistoryError(409, 'ACC does not know the host path of this project, so it can not build the dev container link. Set HOST_WORKSPACE_DIR.');
      }
      return devContainerLink({ hostPath: project.hostPath, folder, containerName: handle.container });
    }
    return attachedContainerLink({ containerName: handle.container, folder });
  }

  private claudeBinaryPath(): string {
    if (this.o.claudeBinaryPath) return this.o.claudeBinaryPath;
    try {
      return `${CONTAINER_BIN_DIR}/claude-${readSdkManifest().version}`;
    } catch {
      return `${CONTAINER_BIN_DIR}/claude`;
    }
  }

  /** Resolves true when the reply ends, and false when the time runs out. */
  private waitForReply(id: number, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        unsubscribe();
        resolve(v);
      };
      const check = () => {
        const s = this.o.sessions.get(id)?.state;
        if (!s || !BUSY.includes(s)) finish(true);
        else if (s === 'waiting') finish(false);
      };
      const unsubscribe = this.o.bus.subscribe((e) => {
        if (e.type === 'conversation.state' && e.data.conversationId === id) check();
      });
      const timer = setTimeout(() => finish(false), ms);
      const poll = setInterval(check, 1000);
      timer.unref?.();
      poll.unref?.();
      check();
    });
  }

  // -------------------------------------------------------------------------
  // Bring back to ACC (spec section 6.15, item 9, and section 6.19, item 2)

  bringBack(conversationId: number, input: BringBackInput = {}): Promise<BringBackResult> {
    return this.guard(`conversation:${conversationId}`, () => this.bringBackNow(conversationId, input));
  }

  private async bringBackNow(id: number, input: BringBackInput): Promise<BringBackResult> {
    const c = this.o.sessions.get(id);
    if (!c) throw new HistoryError(404, 'Conversation not found');
    if (c.state !== 'in_vscode') throw new HistoryError(409, 'The conversation is not in VS Code.');
    const sessionId = c.sdkSessionId!;
    const rec = this.store.get(id);

    const handle = await this.ensureRuntime(c.projectId);
    const storage = this.storage(handle);
    const paths = await storage.findSession(sessionId);
    const recordPath = (rec?.runtimeRecordPath && paths.includes(rec.runtimeRecordPath) ? rec.runtimeRecordPath : null) ?? paths[0] ?? null;
    const offset = recordPath && recordPath === rec?.runtimeRecordPath ? rec.recordOffset : 0;
    const stat = recordPath ? await storage.stat(recordPath) : null;

    // 1. The conversation must not be live in VS Code (item 9.1, with the rule of item 4).
    const probe = this.o.liveProbe?.(sessionId);
    const reasons = liveReasons({
      ageMs: stat ? stat.ageSeconds * 1000 : null,
      changedSinceHandoff: stat ? stat.sizeBytes !== offset : false,
      openOutsidePrompts: this.store.openOutsidePrompts(sessionId),
      probeReasons: probe ? [probe] : [],
    });
    if (reasons.length > 0 && !input.confirmLive) throw liveError(reasons, 'bring-back');

    // 2. Store the part of the record that VS Code added (item 9.2).
    let added = 0;
    let newOffset = offset;
    if (recordPath && stat && stat.sizeBytes > offset) {
      const text = await storage.readFrom(recordPath, offset);
      const { lines, consumedBytes } = completeLines(text);
      const known = this.store.storedUuids(id);
      const messages = recordLinesToMessages(lines, 'vscode').filter((m) => !m.sdkUuid || !known.has(m.sdkUuid));
      this.store.transaction(() => {
        for (const m of messages) {
          this.o.sessions.store.appendMessage({ conversationId: id, origin: m.origin, type: m.type, subtype: m.subtype, sdkUuid: m.sdkUuid, content: m.content });
        }
      });
      added = messages.length;
      newOffset = offset + consumedBytes;
    }
    if (rec) this.store.markRead(id, { ...(recordPath ? { runtimeRecordPath: recordPath } : {}), recordOffset: newOffset, addedMessages: added });
    this.store.markBack(id);

    // 3. Make the conversation ACC's again. The next message resumes the same session ID (item 9.3).
    this.o.sessions.setInVscode(id, false);
    this.note(id, added > 0 ? `ACC brought this conversation back from VS Code with ${added} new messages.` : 'ACC brought this conversation back from VS Code. VS Code added no messages.');
    if (added > 0) this.o.bus.publish('conversation.history_imported', { conversationId: id, count: added, source: 'vscode' });
    if (!recordPath) this.log('bring back found no record', { conversationId: id, sessionId });
    if (input.message?.trim()) this.o.sessions.send(id, input.message);
    return { conversation: this.o.sessions.get(id)!, imported: added };
  }

  private note(id: number, text: string): void {
    const message = this.o.sessions.store.appendMessage({ conversationId: id, origin: 'acc', type: 'acc_note', content: { text } });
    this.o.bus.publish('conversation.message', { conversationId: id, message });
  }
}

function liveError(reasons: string[], action: 'continue' | 'bring-back'): HistoryError {
  const error =
    action === 'continue'
      ? 'This conversation may still be open as an outside session. Continuing it in ACC would split it into two copies. Confirm to continue anyway.'
      : 'This conversation may still be open in VS Code. Close it there first, or confirm that it is closed.';
  const body: LiveWarning = { code: 'live', error, needsConfirmation: true, reasons };
  return new HistoryError(409, error, body as unknown as Record<string, unknown>);
}

function titleFrom(text: string): string {
  const line = text.split('\n')[0]!.trim();
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

