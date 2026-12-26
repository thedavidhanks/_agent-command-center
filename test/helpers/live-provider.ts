// Saves the real model provider for a live test, as Dave does on the setup
// screen. Under Vitest, createContext ignores the environment's project ID, so
// without this step a live test would call the placeholder project.
import type { AppContext } from '../../src/server/context.js';

export function saveLiveProvider(ctx: AppContext): void {
  const projectId = process.env.ANTHROPIC_VERTEX_PROJECT_ID?.trim();
  if (!projectId) throw new Error('A live test needs ANTHROPIC_VERTEX_PROJECT_ID.');
  const provider = ctx.settings.get('sessions.defaultProvider');
  ctx.settings.set('sessions.defaultProvider', {
    ...provider,
    env: { ...provider.env, ANTHROPIC_VERTEX_PROJECT_ID: projectId, CLOUD_ML_REGION: process.env.CLOUD_ML_REGION?.trim() || 'global' },
  });
}
