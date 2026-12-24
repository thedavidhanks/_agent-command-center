// Parses and builds a project's `provider_json` column (spec section 6.14).
//
// Storage, by what `provider_json` holds:
//   null                                   -> "own": the project's own dev
//                                              container or Claude settings
//                                              decide.
//   {"kind":"default"}                     -> "default": ACC's default
//                                              provider, forced even over the
//                                              project's own files.
//   {"kind":"vertex","env":{...},"model"?} -> "vertex": a specific Vertex
//                                              project, forced and merged
//                                              over the default's env.
// Dave chose Vertex only for now on 2026-12-24, 03:51 UTC. The shape leaves
// room for a later provider kind (spec section 6.14, item 4).
import { PROVIDER_VARS, type ProviderSetting } from '../../shared/providers.js';
import { InvalidInputError } from '../git/errors.js';

// A real GCP project ID is 6 to 30 characters.
export const GCP_PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
export const REGION = /^[a-z0-9-]{2,40}$/;
export const MODEL = /^[A-Za-z0-9._@:/[\]-]{1,100}$/;

const isProviderVar = (k: string): boolean => (PROVIDER_VARS as readonly string[]).includes(k);

/** Parses one project's `provider_json` column into a ProviderSetting. A null or malformed value means "own" (spec section 6.14, item 3). */
export function parseProviderJson(raw: string | null): ProviderSetting {
  if (!raw) return { kind: 'own', env: {}, model: null };
  try {
    const v = JSON.parse(raw) as { kind?: unknown; env?: Record<string, unknown>; model?: unknown };
    if (v.kind === 'default') return { kind: 'default', env: {}, model: null };
    const env: Record<string, string> = {};
    for (const [k, val] of Object.entries(v.env ?? {})) {
      if (typeof val === 'string' && isProviderVar(k)) env[k] = val;
    }
    return { kind: 'vertex', env, model: typeof v.model === 'string' ? v.model : null };
  } catch {
    return { kind: 'own', env: {}, model: null };
  }
}

export interface ProviderInput {
  kind: 'own' | 'default' | 'vertex';
  projectId?: string | null;
  region?: string | null;
  model?: string | null;
}

/**
 * Validates a project's provider choice and builds the JSON to store, or
 * null for "own". Throws InvalidInputError with one sentence per problem.
 */
export function providerJsonFor(input: ProviderInput): string | null {
  if (input.kind === 'own') return null;
  if (input.kind === 'default') return JSON.stringify({ kind: 'default' });
  const env: Record<string, string> = { CLAUDE_CODE_USE_VERTEX: '1' };
  if (input.projectId) {
    if (!GCP_PROJECT.test(input.projectId)) throw new InvalidInputError('The Vertex project ID is not valid.');
    env.ANTHROPIC_VERTEX_PROJECT_ID = input.projectId;
  }
  if (input.region) {
    if (!REGION.test(input.region)) throw new InvalidInputError('The Vertex region is not valid.');
    env.CLOUD_ML_REGION = input.region;
  }
  if (input.model && !MODEL.test(input.model)) throw new InvalidInputError('The model name has a character that is not allowed.');
  return JSON.stringify({ kind: 'vertex', env, ...(input.model ? { model: input.model } : {}) });
}
