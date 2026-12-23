// ACC project agents and skills (spec section 6.19, items 13.3 and 15). ACC
// keeps them in its database. The project's repo stays unchanged.
//
// Integration point for the session manager (spec section 11, item 17):
//   1. `projectAgentsForSession(db, projectId)` returns the enabled agents in
//      the shape of the SDK's `agents` option. Since milestone M14 the session
//      manager passes it as `options.agents` when it starts a Claude process.
//   2. `projectSkillsForSession(db, projectId)` returns the enabled skills.
//      The SDK has no option that takes a skill's text. Since milestone M18
//      the session manager writes them as a local plugin in the container
//      before it starts Claude and passes it as `options.plugins`
//      (sessions/skills-plugin.ts).
import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { Db } from '../db/index.js';

export interface ProjectAgent {
  id: number;
  projectId: number;
  kind: 'agent' | 'skill';
  name: string;
  description: string;
  prompt: string;
  tools: string[] | null;
  model: string | null;
  source: 'dave' | 'finding' | 'suggestion';
  findingId: number | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

interface Row {
  id: number;
  project_id: number;
  kind: 'agent' | 'skill';
  name: string;
  description: string;
  prompt: string;
  tools_json: string | null;
  model: string | null;
  source: ProjectAgent['source'];
  finding_id: number | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

/** Names that Claude Code accepts for an agent or a skill. */
export const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

function toAgent(r: Row): ProjectAgent {
  let tools: string[] | null = null;
  if (r.tools_json) {
    try {
      const v = JSON.parse(r.tools_json) as unknown;
      tools = Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string') : null;
    } catch {
      tools = null;
    }
  }
  return {
    id: r.id,
    projectId: r.project_id,
    kind: r.kind,
    name: r.name,
    description: r.description,
    prompt: r.prompt,
    tools,
    model: r.model,
    source: r.source,
    findingId: r.finding_id,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function listProjectAgents(db: Db, projectId: number): ProjectAgent[] {
  return (db.prepare('SELECT * FROM project_agents WHERE project_id = ? ORDER BY kind, name').all(projectId) as Row[]).map(toAgent);
}

export function getProjectAgent(db: Db, projectId: number, kind: 'agent' | 'skill', name: string): ProjectAgent | null {
  const r = db.prepare('SELECT * FROM project_agents WHERE project_id = ? AND kind = ? AND name = ?').get(projectId, kind, name) as Row | undefined;
  return r ? toAgent(r) : null;
}

export interface ProjectAgentInput {
  kind: 'agent' | 'skill';
  name: string;
  description: string;
  prompt: string;
  tools?: string[] | null;
  model?: string | null;
  source?: ProjectAgent['source'];
  findingId?: number | null;
}

/** Adds an agent or skill, or replaces the one with the same name. */
export function upsertProjectAgent(db: Db, projectId: number, input: ProjectAgentInput, now: string): ProjectAgent {
  db.prepare(
    `INSERT INTO project_agents (project_id, kind, name, description, prompt, tools_json, model, source, finding_id, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT (project_id, kind, name) DO UPDATE SET description = excluded.description, prompt = excluded.prompt,
       tools_json = excluded.tools_json, model = excluded.model, source = excluded.source, finding_id = excluded.finding_id,
       enabled = 1, updated_at = excluded.updated_at`,
  ).run(
    projectId,
    input.kind,
    input.name,
    input.description,
    input.prompt,
    input.tools ? JSON.stringify(input.tools) : null,
    input.model ?? null,
    input.source ?? 'dave',
    input.findingId ?? null,
    now,
    now,
  );
  return getProjectAgent(db, projectId, input.kind, input.name)!;
}

export function deleteProjectAgent(db: Db, projectId: number, id: number): boolean {
  return db.prepare('DELETE FROM project_agents WHERE id = ? AND project_id = ?').run(id, projectId).changes > 0;
}

/** The enabled project agents as the SDK's `agents` option (spec section 6.19, item 13.3). */
export function projectAgentsForSession(db: Db, projectId: number): Record<string, AgentDefinition> {
  const out: Record<string, AgentDefinition> = {};
  for (const a of listProjectAgents(db, projectId)) {
    if (a.kind !== 'agent' || !a.enabled) continue;
    out[a.name] = {
      description: a.description,
      prompt: a.prompt,
      ...(a.tools?.length ? { tools: a.tools } : {}),
      ...(a.model ? { model: a.model } : {}),
    };
  }
  return out;
}

/** The enabled project skills. The session manager decides how to deliver them. */
export function projectSkillsForSession(db: Db, projectId: number): { name: string; description: string; body: string }[] {
  return listProjectAgents(db, projectId)
    .filter((a) => a.kind === 'skill' && a.enabled)
    .map((a) => ({ name: a.name, description: a.description, body: a.prompt }));
}
