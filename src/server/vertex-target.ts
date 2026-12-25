// Which Vertex project and region ACC's own Claude calls use: the indexer, the
// classifier, the judge, the advisor, and the grader (main spec section 6.14,
// item 2).
//
// They follow the default provider in Settings, which already resolves a saved
// value, the private defaults file, ACC's own environment, and the placeholder
// in that order. Callers resolve it at call time, so a provider that Dave saves
// works at once, without a restart (Phase 8 spec section 4.3, step 1).
import { AnthropicVertex } from '@anthropic-ai/vertex-sdk';
import { isPlaceholderVertexProject, type Settings } from './settings.js';

export interface VertexTarget {
  projectId: string;
  region: string;
}

/** The current target, or null while no real project ID is set. Under Vitest it is null unless ACC_LIVE=1 is set. */
export function vertexTarget(settings: Settings): VertexTarget | null {
  if (process.env.VITEST && process.env.ACC_LIVE !== '1') return null;
  const { env } = settings.get('sessions.defaultProvider');
  const projectId = env.ANTHROPIC_VERTEX_PROJECT_ID?.trim() ?? '';
  if (!projectId || isPlaceholderVertexProject(projectId)) return null;
  return { projectId, region: env.CLOUD_ML_REGION?.trim() || 'global' };
}

/** Gives the client for the current target, and keeps it until the target changes. */
export class VertexClients {
  private made: { key: string; client: AnthropicVertex } | null = null;

  constructor(private readonly target: () => VertexTarget | null) {}

  get(): AnthropicVertex {
    const t = this.target();
    if (!t) throw new Error('No Vertex project is set, so ACC cannot call Claude. Save your model provider on the Settings page.');
    const key = `${t.projectId}\n${t.region}`;
    if (this.made?.key !== key) this.made = { key, client: new AnthropicVertex({ projectId: t.projectId, region: t.region }) };
    return this.made.client;
  }
}
