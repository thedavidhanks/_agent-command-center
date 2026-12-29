// A scripted stand-in for the Agent SDK's query() for the Playwright tests
// (milestone M7). The real session manager (milestone M3) drives it, so
// conversations, messages, prompts, and answers all pass through the real
// manager and the real prompt broker. No Claude process starts and no model
// is called.
//
// Each query reads the user messages that the manager sends. A message whose
// text has a registered script runs that script. Any other message gets the
// reply "Fake agent received: <text>".

class Channel {
  items = [];
  waiters = [];
  ended = false;

  push(item) {
    if (this.ended) return;
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }

  next() {
    if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
    if (this.ended) return Promise.resolve({ value: undefined, done: true });
    return new Promise((resolve) => this.waiters.push(resolve));
  }
}

const uuid = () => crypto.randomUUID();

function textOf(message) {
  const c = message?.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (b && b.type === 'text' ? b.text : '')).join('');
  return '';
}

class FakeQuery {
  out = new Channel();
  controller = new AbortController();
  sessionId;
  started = false;
  /** Running totals for the session, as Claude Code reports them in each result. */
  usage = {};
  cost = 0;

  constructor(params, scripts) {
    this.options = params.options;
    // A resumed session keeps its ID, like Claude Code without forkSession.
    this.sessionId = params.options?.resume ?? `e2e-${uuid()}`;
    this.scripts = scripts;
    void this.run(params.prompt[Symbol.asyncIterator]());
  }

  [Symbol.asyncIterator]() {
    return { next: () => this.out.next() };
  }

  async interrupt() {
    return undefined;
  }

  /** Haiku has no auto mode, as in Claude Code. */
  async setPermissionMode(mode) {
    if (mode === 'auto' && /haiku/.test(this.options.model ?? '')) throw new Error('Cannot set permission mode to auto: auto mode unavailable for this model');
    return { mode };
  }

  /** Refuses a name with "nonsense" in it, and echoes a change as Claude Code does. */
  async setModel(model) {
    if (/nonsense/.test(model)) throw new Error(`Model '${model}' not found`);
    this.options.model = model;
    this.emit({ type: 'user', message: { role: 'user', content: `<local-command-stdout>Set model to \`${model}\`</local-command-stdout>` }, parent_tool_use_id: null });
  }

  async supportedModels() {
    return [{ value: 'claude-fable-5-2', resolvedModel: 'claude-fable-5-2', displayName: 'Fable' }];
  }

  async supportedCommands() {
    return [
      { name: 'compact', description: 'Free up context by summarizing the conversation so far', argumentHint: '<optional custom summarization instructions>' },
      { name: 'context', description: 'Show current context usage', argumentHint: '' },
      { name: 'clear', description: 'Start a new session with empty context', argumentHint: '[name]', aliases: ['reset', 'new'] },
      { name: 'model', description: 'Set the AI model', argumentHint: '<model>' },
      { name: 'color', description: 'Set the prompt bar color', argumentHint: '' },
      { name: 'next-issue', description: 'Recommend the single next issue to work on and why.', argumentHint: '' },
    ];
  }

  close() {
    this.controller.abort();
    this.out.end();
  }

  emit(msg) {
    this.out.push({ session_id: this.sessionId, uuid: uuid(), ...msg });
  }

  async run(input) {
    for (;;) {
      const r = await input.next();
      // Claude Code exits once its input ends, which ends the output stream.
      if (r.done || this.out.ended) {
        this.out.end();
        return;
      }
      if (!this.started) {
        this.started = true;
        this.emit({ type: 'system', subtype: 'init', model: this.options.model ?? 'claude-opus-5-5', cwd: this.options.cwd, tools: [] });
      }
      const text = textOf(r.value);
      const script = this.scripts.get(text);
      this.scripts.delete(text);
      try {
        await (script ?? echo(text))(this.controls());
      } catch (err) {
        this.emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `The fake agent failed: ${err.message}` }] }, parent_tool_use_id: null });
        this.result();
      }
    }
  }

  /** Emits a result with the session's running totals. */
  result({ durationMs = 1200, numTurns = 1, models = { 'claude-opus-5-5': { inputTokens: 120, outputTokens: 30, costUSD: 0.002 } } } = {}) {
    for (const [model, u] of Object.entries(models)) {
      const prev = this.usage[model] ?? { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 };
      this.usage[model] = {
        inputTokens: prev.inputTokens + (u.inputTokens ?? 0),
        outputTokens: prev.outputTokens + (u.outputTokens ?? 0),
        cacheReadInputTokens: prev.cacheReadInputTokens + (u.cacheReadInputTokens ?? 0),
        cacheCreationInputTokens: prev.cacheCreationInputTokens + (u.cacheCreationInputTokens ?? 0),
        costUSD: prev.costUSD + (u.costUSD ?? 0),
      };
      this.cost += u.costUSD ?? 0;
    }
    this.emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      num_turns: numTurns,
      duration_ms: durationMs,
      duration_api_ms: durationMs,
      result: 'ok',
      total_cost_usd: Math.round(this.cost * 10000) / 10000,
      usage: {},
      modelUsage: structuredClone(this.usage),
      permission_denials: [],
    });
  }

  controls() {
    return {
      say: (text, parent = null) => this.emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, parent_tool_use_id: parent }),
      assistant: (content, parent = null) => this.emit({ type: 'assistant', message: { role: 'assistant', content }, parent_tool_use_id: parent }),
      toolResult: (id, content, toolUseResult, parent = null) =>
        this.emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }, parent_tool_use_id: parent, tool_use_result: toolUseResult }),
      /** Asks the manager's canUseTool, which opens a prompt in the broker. It settles when Dave answers. */
      ask: (toolName, input, suggestions) =>
        this.options.canUseTool(toolName, input, { signal: this.controller.signal, suggestions, toolUseID: `toolu_${uuid().slice(0, 8)}` }),
      result: (opts) => this.result(opts),
    };
  }
}

function echo(text) {
  return async (c) => {
    await new Promise((r) => setTimeout(r, 150));
    c.say(`Fake agent received: ${text}`);
    c.result();
  };
}

export function createFakeSdk() {
  const scripts = new Map();
  return {
    /** The QueryFn for the session manager. */
    queryFn: (params) => new FakeQuery(params, scripts),
    /** Runs `fn` when a query receives a user message with exactly this text. */
    script(text, fn) {
      scripts.set(text, fn);
    },
  };
}
