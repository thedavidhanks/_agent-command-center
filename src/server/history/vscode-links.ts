// vscode:// links that open a folder inside a running container (spec section
// 6.15, item 6.3, and section 11, item 13).
//
// The formats come from spike 8. Dave has not tested them yet, so every link
// carries a note that says so.
//
// 1. A repo dev container opens with
//    `vscode://vscode-remote/dev-container+<hex>/<folder in container>`.
//    `<hex>` is the UTF-8 hex of a JSON object with the host folder and the
//    config file. Older Dev Containers versions take the hex of the host
//    folder alone, which ACC offers as the alternate link.
// 2. An ACC container opens with
//    `vscode://vscode-remote/attached-container+<hex>/<folder in container>`.
//    `<hex>` is the UTF-8 hex of `{"containerName":"/<name>"}`, with Docker's
//    leading slash.
// 3. Opening a dev container through a link ignores the config's
//    workspaceFolder, so the folder always goes in the link's path.
import type { VscodeLink } from '../../shared/history.js';

export const UNVERIFIED_NOTE =
  'Dave has not tested this link format yet (spike 8). If VS Code does not open the folder, try the other link, or attach to the container from VS Code by hand.';

export function hexUtf8(text: string): string {
  return Buffer.from(text, 'utf8').toString('hex');
}

/** Encodes each segment of a container folder for a URL path. */
export function encodeFolderPath(folder: string): string {
  const clean = folder.startsWith('/') ? folder : `/${folder}`;
  return clean
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/**
 * The path part of a VS Code file URI for a host path.
 * `c:\Users\dave_\x` becomes `/c:/Users/dave_/x`, and a POSIX path stays as it is.
 */
export function hostPathToUriPath(hostPath: string): string {
  const m = /^([A-Za-z]):[\\/]*(.*)$/.exec(hostPath);
  if (m) {
    const rest = m[2]!.replace(/\\/g, '/').replace(/\/+$/, '');
    return `/${m[1]!.toLowerCase()}:/${rest}`;
  }
  return hostPath.replace(/\/+$/, '') || '/';
}

/** Joins a host folder and a relative path with the host's own separator. */
export function joinHostPath(hostPath: string, rel: string): string {
  const windows = /^[A-Za-z]:/.test(hostPath) || hostPath.includes('\\');
  const sep = windows ? '\\' : '/';
  const base = hostPath.replace(/[\\/]+$/, '');
  return [base, ...rel.split('/').filter(Boolean)].join(sep);
}

export function devContainerLink(input: { hostPath: string; folder: string; containerName: string; configFile?: string }): VscodeLink {
  const configFile = input.configFile ?? joinHostPath(input.hostPath, '.devcontainer/devcontainer.json');
  const authority = {
    hostPath: input.hostPath,
    configFile: { $mid: 1, path: hostPathToUriPath(configFile), scheme: 'file' },
  };
  const folder = encodeFolderPath(input.folder);
  return {
    kind: 'dev-container',
    url: `vscode://vscode-remote/dev-container+${hexUtf8(JSON.stringify(authority))}${folder}`,
    alternateUrl: `vscode://vscode-remote/dev-container+${hexUtf8(input.hostPath)}${folder}`,
    folder: input.folder,
    containerName: input.containerName,
    verified: false,
    note: UNVERIFIED_NOTE,
  };
}

export function attachedContainerLink(input: { containerName: string; folder: string }): VscodeLink {
  const name = input.containerName.startsWith('/') ? input.containerName : `/${input.containerName}`;
  return {
    kind: 'attached-container',
    url: `vscode://vscode-remote/attached-container+${hexUtf8(JSON.stringify({ containerName: name }))}${encodeFolderPath(input.folder)}`,
    alternateUrl: null,
    folder: input.folder,
    containerName: name.slice(1),
    verified: false,
    note: UNVERIFIED_NOTE,
  };
}
