#!/usr/bin/env node
// Spike for spec sections 6.6 and 6.7.
// Runs an Agent SDK query whose Claude process lives in another container,
// reached through `docker exec -i`. It also exercises canUseTool,
// AskUserQuestion answers, "allow always" through updatedPermissions, and an
// SDK PreToolUse hook callback over that transport.
//
// Usage:
//   ACC_SDK_PATH=/tmp/acc-sdk/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs \
//   node sdk-docker-exec.mjs <container> <binary path in container> <cwd in container> <scenario>
//
// Scenarios: hello, bash, ask, always.
import { spawn } from 'node:child_process';

const sdkPath = process.env.ACC_SDK_PATH ?? '@anthropic-ai/claude-agent-sdk';
const { query } = await import(sdkPath);

const [container, binPath, cwd, scenario = 'hello'] = process.argv.slice(2);
const model = process.env.SPIKE_MODEL ?? 'claude-sonnet-5-6';

// A prefix filter: only variables whose names start with one of these
// prefixes cross into the project container. Everything else in the SDK's env
// (this container's PATH, HOME, tokens) stays here. Production code should
// use an exact allow-list instead.
const PASS_PREFIXES = ['CLAUDE_CODE_', 'CLAUDE_AGENT_SDK', 'ANTHROPIC_', 'CLOUD_ML_', 'ACC_', 'VERTEX_', 'DISABLE_', 'MCP_', 'BUN_'];
const DROP = new Set(['CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_SSE_PORT', 'CLAUDE_CODE_IDE_HOST_OVERRIDE']);

let spawnSeen;
function spawnInContainer(opts) {
  const names = Object.keys(opts.env).filter(
    (k) => opts.env[k] !== undefined && !DROP.has(k) && PASS_PREFIXES.some((p) => k.startsWith(p)),
  );
  spawnSeen = {
    command: opts.command,
    args: opts.args,
    cwd: opts.cwd,
    passedEnv: names,
    allEnvKeys: Object.keys(opts.env),
  };
  // `-e NAME` without a value makes docker read the value from its own
  // environment, so secrets never appear on a command line.
  const dockerArgs = ['exec', '-i', '-u', 'vscode', '-w', cwd];
  for (const n of names) dockerArgs.push('-e', n);
  dockerArgs.push(container, binPath, ...opts.args);
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  for (const n of names) env[n] = opts.env[n];
  // Do not pass opts.signal to spawn. Killing `docker exec` does not kill the
  // process inside the container, so the SDK's stdin EOF must do that.
  const child = spawn('docker', dockerArgs, { stdio: ['pipe', 'pipe', 'pipe'], env });
  child.stderr.on('data', (d) => process.stderr.write(`[claude stderr] ${d}`));
  opts.signal.addEventListener('abort', () => { if (!child.killed) child.kill('SIGTERM'); });
  return child;
}

const events = [];
const log = (e) => { events.push(e); console.log(JSON.stringify(e)); };

const prompts = {
  hello: 'Reply with exactly the word: pong',
  bash: 'Run the shell command `touch acc-file.txt && echo acc-bash-ok` with the Bash tool and reply with its output only.',
  ask: 'Use the AskUserQuestion tool to ask me one question: "Which color do you prefer?" with the options Red and Blue. Then reply with only the color I chose.',
  always: 'Run the shell command `touch first.txt` with the Bash tool, then run `touch second.txt` with the Bash tool in a separate call. Reply with the word done.',
};

const result = query({
  prompt: prompts[scenario],
  options: {
    model,
    cwd,
    permissionMode: 'default',
    settingSources: ['user', 'project', 'local'],
    maxTurns: 6,
    // A minimal env built from scratch. The SDK adds its own keys to it.
    env: Object.fromEntries(Object.entries({
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      CLAUDE_CODE_USE_VERTEX: process.env.CLAUDE_CODE_USE_VERTEX,
      ANTHROPIC_VERTEX_PROJECT_ID: process.env.ANTHROPIC_VERTEX_PROJECT_ID,
      CLOUD_ML_REGION: process.env.CLOUD_ML_REGION,
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5-6",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-4-5@20251001",
      CLAUDE_CODE_SUBAGENT_MODEL: "claude-sonnet-5-6",
      ACC_MANAGED: "1",
    }).filter(([, v]) => v !== undefined)),
    spawnClaudeCodeProcess: spawnInContainer,
    canUseTool: async (toolName, input, options) => {
      log({ ev: 'canUseTool', toolName, input, suggestions: options.suggestions, toolUseID: options.toolUseID, agentID: options.agentID, decisionReason: options.decisionReason });
      if (toolName === 'AskUserQuestion') {
        const answers = {};
        for (const q of input.questions) answers[q.question] = q.options.at(-1).label;
        return { behavior: 'allow', updatedInput: { ...input, answers } };
      }
      if (scenario === 'always') {
        return {
          behavior: 'allow',
          updatedInput: input,
          updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'touch:*' }], behavior: 'allow', destination: 'session' }],
        };
      }
      return { behavior: 'allow', updatedInput: input };
    },
    hooks: {
      PreToolUse: [{ hooks: [async (input) => { log({ ev: 'PreToolUse hook', tool_name: input.tool_name, tool_input: input.tool_input, cwd: input.cwd }); return { continue: true }; }] }],
    },
  },
});

for await (const msg of result) {
  if (msg.type === 'system' && msg.subtype === 'init') log({ ev: 'init', session_id: msg.session_id, model: msg.model, cwd: msg.cwd, permissionMode: msg.permissionMode, claude_code_version: msg.claude_code_version });
  else if (msg.type === 'assistant') log({ ev: 'assistant', content: msg.message.content.map((c) => c.type === 'text' ? { text: c.text } : { type: c.type, name: c.name, input: c.input }) });
  else if (msg.type === 'user') log({ ev: 'user', content: Array.isArray(msg.message.content) ? msg.message.content.map((c) => c.type === 'tool_result' ? { tool_result: typeof c.content === 'string' ? c.content : c.content } : c.type) : msg.message.content, tool_use_result: msg.tool_use_result });
  else if (msg.type === 'result') log({ ev: 'result', subtype: msg.subtype, result: msg.result, num_turns: msg.num_turns, duration_ms: msg.duration_ms, total_cost_usd: msg.total_cost_usd, modelUsage: msg.modelUsage, permission_denials: msg.permission_denials });
}
console.log(JSON.stringify({ ev: 'spawn', ...spawnSeen, args: spawnSeen?.args }));
