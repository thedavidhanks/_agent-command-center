// A fake Agent SDK query for session tests. A test drives it by hand: it reads
// the user messages that the manager sends, emits SDK messages, and calls the
// manager's canUseTool and PreToolUse hook as Claude Code would.
import type { HookCallback, Options, PermissionResult, PermissionUpdate, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { QueryFn, QueryLike } from '../../src/server/sessions/manager.js';

class Channel<T> {
  private items: T[] = [];
  private waiters: Array<{ resolve: (r: IteratorResult<T>) => void; reject: (e: unknown) => void }> = [];
  private ended = false;
  private error: unknown = null;

  push(item: T) {
    const w = this.waiters.shift();
    if (w) w.resolve({ value: item, done: false });
    else this.items.push(item);
  }
  end(error: unknown = null) {
    if (this.ended) return;
    this.ended = true;
    this.error = error;
    for (const w of this.waiters.splice(0)) error ? w.reject(error) : w.resolve({ value: undefined, done: true });
  }
  next(): Promise<IteratorResult<T>> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve({ value: item, done: false });
    if (this.ended) return this.error ? Promise.reject(this.error) : Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
}

export class FakeQuery implements QueryLike {
  readonly options: Options;
  private readonly out = new Channel<SDKMessage>();
  private readonly input: AsyncIterator<SDKUserMessage>;
  interrupts = 0;
  closed = false;
  readonly controller = new AbortController();

  constructor(params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) {
    this.options = params.options;
    this.input = params.prompt[Symbol.asyncIterator]();
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return { next: () => this.out.next() };
  }

  /** The next message that the manager sent, or null when the queue ended. */
  async nextUser(): Promise<string | null> {
    const r = await this.input.next();
    if (r.done) return null;
    const c = r.value.message.content;
    return typeof c === 'string' ? c : JSON.stringify(c);
  }

  emit(msg: Record<string, unknown>): void {
    this.out.push(msg as unknown as SDKMessage);
  }

  /** Ends the stream, as when the Claude process exits. */
  finish(error: unknown = null): void {
    this.out.end(error);
  }

  async interrupt(): Promise<undefined> {
    this.interrupts++;
    return undefined;
  }

  /** The modes that the manager asked for, and the modes that this query refuses. */
  modes: string[] = [];
  refusedModes = new Set<string>();

  async setPermissionMode(mode: string): Promise<{ mode: string }> {
    this.modes.push(mode);
    if (this.refusedModes.has(mode)) throw new Error(`Cannot set permission mode to ${mode}: ${mode} mode unavailable for this model`);
    return { mode };
  }

  /** The models that the manager asked for, and the models that this query refuses. */
  models: string[] = [];
  refusedModels = new Set<string>();
  commands: Array<{ name: string; description: string; argumentHint: string; aliases?: string[] }> = [];

  async setModel(model = 'default'): Promise<void> {
    this.models.push(model);
    if (this.refusedModels.has(model)) throw new Error(`Model '${model}' not found`);
  }

  async supportedModels() {
    return [
      { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default' },
      { value: 'claude-fable-5-2', displayName: 'Fable' },
    ];
  }

  async supportedCommands() {
    return this.commands;
  }

  close(): void {
    this.closed = true;
    this.controller.abort();
    this.out.end();
  }

  canUseTool(toolName: string, input: Record<string, unknown>, extra: { suggestions?: PermissionUpdate[]; toolUseID?: string } = {}): Promise<PermissionResult | null> {
    return this.options.canUseTool!(toolName, input, {
      signal: this.controller.signal,
      suggestions: extra.suggestions,
      toolUseID: extra.toolUseID ?? `toolu_${Math.random().toString(36).slice(2)}`,
    } as Parameters<NonNullable<Options['canUseTool']>>[2]);
  }

  async preToolUse(command: string, cwd = '/workspaces/alpha'): Promise<unknown> {
    const hook = this.options.hooks?.PreToolUse?.[0]?.hooks[0] as HookCallback;
    return hook(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command },
        tool_use_id: 'toolu_hook',
        session_id: 's',
        transcript_path: '/tmp/t.jsonl',
        cwd,
      } as Parameters<HookCallback>[0],
      'toolu_hook',
      { signal: this.controller.signal },
    );
  }
}

export interface FakeSdk {
  queryFn: QueryFn;
  queries: FakeQuery[];
  /** Waits for the next query that the manager starts. */
  next(): Promise<FakeQuery>;
}

export function fakeSdk(): FakeSdk {
  const queries: FakeQuery[] = [];
  const waiting: Array<(q: FakeQuery) => void> = [];
  let taken = 0;
  return {
    queries,
    queryFn: (params) => {
      const q = new FakeQuery(params);
      queries.push(q);
      waiting.shift()?.(q);
      return q;
    },
    next() {
      const idx = taken++;
      if (queries[idx]) return Promise.resolve(queries[idx]!);
      return new Promise((resolve) => waiting.push(resolve));
    },
  };
}

// SDK message builders.

export const msg = {
  init: (sessionId: string, model = 'claude-opus-5-5') => ({
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    model,
    cwd: '/workspaces/alpha',
    tools: [],
    uuid: crypto.randomUUID(),
  }),
  text: (text: string, sessionId = 'sess-1', parent: string | null = null, error?: string) => ({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    parent_tool_use_id: parent,
    session_id: sessionId,
    uuid: crypto.randomUUID(),
    ...(error ? { error } : {}),
  }),
  toolUse: (id: string, name: string, input: Record<string, unknown>, parent: string | null = null) => ({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    parent_tool_use_id: parent,
    session_id: 'sess-1',
    uuid: crypto.randomUUID(),
  }),
  toolResult: (id: string, toolUseResult: unknown, parent: string | null = null) => ({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] },
    parent_tool_use_id: parent,
    tool_use_result: toolUseResult,
    session_id: 'sess-1',
    uuid: crypto.randomUUID(),
  }),
  system: (subtype: string, extra: Record<string, unknown>) => ({ type: 'system', subtype, session_id: 'sess-1', uuid: crypto.randomUUID(), ...extra }),
  result: (extra: Record<string, unknown> = {}) => ({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 1,
    duration_ms: 1200,
    duration_api_ms: 1000,
    result: 'ok',
    total_cost_usd: 0.01,
    usage: {},
    modelUsage: {
      'claude-opus-5-5': { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 5, cacheCreationInputTokens: 7, costUSD: 0.009 },
      'claude-haiku-4-5': { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.001 },
    },
    permission_denials: [],
    session_id: 'sess-1',
    uuid: crypto.randomUUID(),
    ...extra,
  }),
};

/** Waits until a condition holds, polling briefly. */
export async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}
