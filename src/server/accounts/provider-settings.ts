// The "Model provider" section of the Settings page (spec sections 6.14 and
// 6.16). Dave asked on 2026-12-24 that Add project offer a default model
// provider, with a way to configure a different one. This module is the
// "configure a different one" half: the default provider that every new
// project, and every project with no own setup, starts from.
//
// A saved value here always wins over the private defaults file, which wins
// over ACC's own environment, which wins over the ship-time placeholder
// (settings.ts, Settings.defaultProviderSource). It changes only ACC's
// database: it never edits a project's own files, and it never touches
// ACC's own container directly. ACC rebuilds each idle ACC container with
// the new values the next time it starts one, because the provider env is
// part of that container's config hash (runtime/acc-container.ts).
import type { FieldChange } from '../../shared/creation.js';
import type { ProviderSettingsView } from '../../shared/accounts.js';
import { InvalidInputError } from '../git/errors.js';
import { GCP_PROJECT, REGION } from '../providers/store.js';
import { isPlaceholderVertexProject, type Settings } from '../settings.js';

export interface ProviderSettingsInput {
  kind: 'vertex';
  projectId: string;
  region: string;
}

export function providerSettingsView(settings: Settings): ProviderSettingsView {
  const current = settings.get('sessions.defaultProvider');
  const projectId = current.env.ANTHROPIC_VERTEX_PROJECT_ID ?? 'your-gcp-project';
  const region = current.env.CLOUD_ML_REGION ?? 'global';
  return {
    kind: 'vertex',
    projectId,
    region,
    source: settings.hasSaved('sessions.defaultProvider') ? 'saved' : settings.defaultProviderSource,
    isPlaceholder: isPlaceholderVertexProject(projectId),
  };
}

/** Checks a provider update. Throws InvalidInputError with one sentence per problem, including the placeholder refusal. */
export function validateProviderSettings(input: ProviderSettingsInput): { projectId: string; region: string } {
  const problems: string[] = [];
  const projectId = input.projectId.trim();
  const region = input.region.trim();
  if (isPlaceholderVertexProject(projectId)) {
    problems.push(`${projectId} is the placeholder Vertex project ID. Type your real Vertex project ID.`);
  } else if (!GCP_PROJECT.test(projectId)) {
    problems.push('The Vertex project ID is not valid.');
  }
  if (!REGION.test(region)) problems.push('The Vertex region is not valid.');
  if (problems.length) throw new InvalidInputError(problems.join(' '));
  return { projectId, region };
}

/** Validates and saves the default provider. Returns the new view and one change entry per changed field. */
export function updateProviderSettings(settings: Settings, input: ProviderSettingsInput): ProviderSettingsView & { changes: FieldChange[] } {
  const clean = validateProviderSettings(input);
  const before = settings.get('sessions.defaultProvider');
  const after = { ...before, env: { ...before.env, ANTHROPIC_VERTEX_PROJECT_ID: clean.projectId, CLOUD_ML_REGION: clean.region } };
  const changes: FieldChange[] = [];
  if (before.env.ANTHROPIC_VERTEX_PROJECT_ID !== clean.projectId) {
    changes.push({ field: 'projectId', before: before.env.ANTHROPIC_VERTEX_PROJECT_ID ?? null, after: clean.projectId });
  }
  if (before.env.CLOUD_ML_REGION !== clean.region) {
    changes.push({ field: 'region', before: before.env.CLOUD_ML_REGION ?? null, after: clean.region });
  }
  // Confirming a pre-filled value saves it too, although nothing changes (Phase 8 spec section 4.2, item 3).
  if (changes.length || !settings.hasSaved('sessions.defaultProvider')) settings.set('sessions.defaultProvider', after);
  return { ...providerSettingsView(settings), changes };
}
