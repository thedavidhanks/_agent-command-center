// Counts active helper agents and collects their usage (spec section 6.6,
// item 8, section 6.20, item 12, and spike section 9).
//
// The Agent tool call's ID joins three sources:
//   1. The `tool_use` block in the lead's assistant message starts a helper.
//   2. Messages whose `parent_tool_use_id` names that ID come from the helper.
//   3. `task_started` and `task_notification` system messages carry it as
//      `tool_use_id`, and the user message that answers the call carries the
//      Agent tool's result with the model and token counts.
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

const AGENT_TOOLS = new Set(['Agent', 'Task']);

export interface HelperUpdate {
  toolUseId: string;
  agentType?: string | null;
  model?: string | null;
  description?: string | null;
  status?: string | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  totalTokens?: number | null;
  toolUses?: number | null;
  durationMs?: number | null;
}

interface ContentBlock {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
}

export class HelperTracker {
  private readonly active = new Set<string>();
  private readonly known = new Set<string>();
  private readonly finished = new Set<string>();

  get activeCount(): number {
    return this.active.size;
  }

  /** Forgets active helpers, for example when the Claude process ends. */
  reset(): void {
    for (const id of this.active) this.finished.add(id);
    this.active.clear();
  }

  /** Reads one SDK message. Returns usage updates for helpers that it touched. */
  observe(msg: SDKMessage): HelperUpdate[] {
    const updates: HelperUpdate[] = [];
    const m = msg as SDKMessage & { parent_tool_use_id?: string | null };

    if (m.type === 'assistant' || m.type === 'user') {
      // A helper whose start ACC missed, as after a resume, still counts.
      if (m.parent_tool_use_id) {
        this.known.add(m.parent_tool_use_id);
        this.start(m.parent_tool_use_id);
      }
    }

    if (m.type === 'assistant') {
      for (const block of contentBlocks(m.message?.content)) {
        if (block.type === 'tool_use' && block.id && block.name && AGENT_TOOLS.has(block.name)) {
          this.known.add(block.id);
          this.start(block.id);
          updates.push({
            toolUseId: block.id,
            agentType: str(block.input?.subagent_type) ?? 'general-purpose',
            description: str(block.input?.description),
            model: str(block.input?.model),
            status: 'running',
          });
        }
      }
    }

    if (m.type === 'user') {
      const results = contentBlocks(m.message?.content).filter((b) => b.type === 'tool_result' && b.tool_use_id && this.known.has(b.tool_use_id));
      for (const block of results) {
        const id = block.tool_use_id!;
        const out = results.length === 1 ? (m as { tool_use_result?: unknown }).tool_use_result : undefined;
        const o = (out && typeof out === 'object' ? out : {}) as Record<string, unknown>;
        if (o.status === 'async_launched') {
          // A background helper keeps running. Its task_notification ends it.
          updates.push({ toolUseId: id, status: 'background', model: str(o.resolvedModel) });
          continue;
        }
        this.end(id);
        if (o.status === 'completed') {
          const usage = (o.usage ?? {}) as Record<string, unknown>;
          updates.push({
            toolUseId: id,
            status: 'completed',
            agentType: str(o.agentType),
            model: str(o.resolvedModel),
            inputTokens: num(usage.input_tokens) ?? 0,
            outputTokens: num(usage.output_tokens) ?? 0,
            cacheReadTokens: num(usage.cache_read_input_tokens) ?? 0,
            cacheCreationTokens: num(usage.cache_creation_input_tokens) ?? 0,
            totalTokens: num(o.totalTokens),
            toolUses: num(o.totalToolUseCount),
            durationMs: num(o.totalDurationMs),
          });
        } else {
          updates.push({ toolUseId: id, status: block.is_error ? 'failed' : 'finished' });
        }
      }
    }

    if (m.type === 'system') {
      const s = m as unknown as Record<string, unknown>;
      const id = str(s.tool_use_id);
      if (id && s.subtype === 'task_started' && (s.subagent_type || this.known.has(id))) {
        this.known.add(id);
        this.start(id);
        updates.push({ toolUseId: id, agentType: str(s.subagent_type), description: str(s.description) });
      }
      if (id && this.known.has(id) && s.subtype === 'task_notification') {
        this.end(id);
        const usage = (s.usage ?? {}) as Record<string, unknown>;
        updates.push({
          toolUseId: id,
          status: str(s.status),
          totalTokens: num(usage.total_tokens),
          toolUses: num(usage.tool_uses),
          durationMs: num(usage.duration_ms),
        });
      }
      if (id && this.known.has(id) && s.subtype === 'task_updated') {
        const status = str((s.patch as Record<string, unknown> | undefined)?.status);
        if (status && ['completed', 'failed', 'stopped', 'killed'].includes(status)) {
          this.end(id);
          updates.push({ toolUseId: id, status });
        }
      }
    }
    return updates;
  }

  private start(id: string): void {
    if (this.finished.has(id)) return;
    this.active.add(id);
  }

  private end(id: string): void {
    this.active.delete(id);
    this.finished.add(id);
  }
}

function contentBlocks(content: unknown): ContentBlock[] {
  return Array.isArray(content) ? (content as ContentBlock[]) : [];
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
