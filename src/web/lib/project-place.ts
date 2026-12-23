// Where a project's files live, in words for the pages (milestone M19).
import type { Project } from '../../shared/types';

/** The Home group that holds every project which ACC keeps in its own volume. */
export const VOLUME_GROUP = 'ACC volumes';

/** "Stored in ACC volume acc-project-demo" for a volume project, else the workspace folder. */
export function projectPlace(p: Pick<Project, 'storage' | 'volumeName' | 'relPath'>): string {
  return p.storage === 'volume' ? `Stored in ACC volume ${p.volumeName ?? ''}` : p.relPath;
}

/** The short label of a project row: the name for a volume project, else the folder. */
export function projectLabel(p: Pick<Project, 'storage' | 'name' | 'relPath'>): string {
  return p.storage === 'volume' ? p.name : p.relPath;
}

/** How to open a volume project's files in VS Code, as full sentences. */
export function volumeOpenHint(containerName: string, workFolder: string): string {
  return (
    `To open the files in VS Code, start the project's container first. ` +
    `Then run "Dev Containers: Attach to Running Container" and pick ${containerName}. ` +
    `The project's files are in ${workFolder}.`
  );
}
