// Helpers for projects that live in their own Docker volume (milestone M19).
//
// ACC's own container can't mount a project volume, so every feature that
// reads a project's files from ACC's side must either go through a container
// or say clearly that it can't work for a volume project yet.
import type { Project } from '../shared/types.js';
import { ConflictError } from './git/errors.js';

export function isVolumeProject(p: Pick<Project, 'storage'>): boolean {
  return p.storage === 'volume';
}

/** One sentence that says where a volume project lives and how to open it. */
export function volumeWhere(p: Pick<Project, 'name' | 'volumeName' | 'slug'>): string {
  return `"${p.name}" is stored in ACC volume ${p.volumeName ?? `acc-project-${p.slug}`}. Open its files in VS Code by attaching to the project's running ACC container.`;
}

/** The error for a feature that can't read a volume project yet. */
export function volumeUnavailable(p: Pick<Project, 'name' | 'volumeName' | 'slug'>, feature: string): ConflictError {
  return new ConflictError(`${feature} can't read a project in an ACC volume yet. ${volumeWhere(p)}`);
}
