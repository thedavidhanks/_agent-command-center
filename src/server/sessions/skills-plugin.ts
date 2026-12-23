// Delivers ACC project skills to a session as a local plugin (spec section
// 6.19, item 13.3, and section 11, item 17).
//
// The SDK takes no skill text. It does take `plugins: [{ type: 'local', path }]`,
// which becomes one `--plugin-dir` flag for the Claude process. The Claude
// process runs inside the project's container, so the plugin folder must be
// there too. ACC writes it under /tmp/acc/skills/<process id>, which belongs
// to the container's remote user:
//   1. Every file's contents travel over `docker exec -i` stdin, never on a
//      command line.
//   2. ACC never writes into the project's repo or worktree.
//   3. A second exec checks each file's size, because the docker proxy can
//      cut a stream soon after stdin closes.
//   4. The session manager removes the folder when the Claude process ends.
import path from 'node:path';
import { CONTAINER_BIN_DIR } from './binary.js';
import type { DockerClient } from './docker.js';
import type { RuntimeHandle } from './runtime-port.js';

export interface SessionSkill {
  name: string;
  description: string;
  body: string;
}

/** The parent of every per-session plugin folder inside a container. */
export const SKILLS_ROOT = `${CONTAINER_BIN_DIR}/skills`;
/** The plugin's name. Claude Code shows each skill as acc-project:<name>. */
export const SKILLS_PLUGIN_NAME = 'acc-project';
/** Names that Claude Code accepts for a skill. It matches AGENT_NAME in review/project-agents.ts. */
const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface SkillPluginWriter {
  /** Writes the plugin and returns its folder inside the container, or null when no skill is valid. */
  write(handle: RuntimeHandle, processId: string, skills: SessionSkill[]): Promise<string | null>;
  /** Removes a folder that `write` returned. */
  remove(handle: RuntimeHandle, dir: string): Promise<void>;
}

/** One SKILL.md file. The description is a JSON string, which YAML reads as a quoted string. */
export function skillMarkdown(skill: SessionSkill): string {
  const description = skill.description.replace(/\s+/g, ' ').trim();
  return ['---', `name: ${skill.name}`, `description: ${JSON.stringify(description)}`, '---', '', skill.body.trim(), ''].join('\n');
}

/** The plugin's files, relative to its folder. Invalid or repeated names are left out. */
export function skillPluginFiles(skills: SessionSkill[]): { rel: string; content: string }[] {
  const seen = new Set<string>();
  const files: { rel: string; content: string }[] = [];
  for (const s of skills) {
    if (!SKILL_NAME.test(s.name) || seen.has(s.name)) continue;
    seen.add(s.name);
    files.push({ rel: `skills/${s.name}/SKILL.md`, content: skillMarkdown(s) });
  }
  if (files.length === 0) return [];
  const manifest = {
    name: SKILLS_PLUGIN_NAME,
    version: '1.0.0',
    description: 'ACC project skills. ACC writes this folder for one Claude process and removes it afterward.',
  };
  return [{ rel: '.claude-plugin/plugin.json', content: `${JSON.stringify(manifest, null, 2)}\n` }, ...files];
}

/** The plugin folder of one Claude process. */
export function skillPluginDir(processId: string): string {
  const safe = processId.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80) || 'session';
  return `${SKILLS_ROOT}/${safe}`;
}

/** Writes and removes the plugin with docker exec as the runtime's remote user. */
export class DockerSkillPluginWriter implements SkillPluginWriter {
  constructor(private readonly docker: DockerClient) {}

  async write(handle: RuntimeHandle, processId: string, skills: SessionSkill[]): Promise<string | null> {
    const files = skillPluginFiles(skills);
    if (files.length === 0) return null;
    const dir = skillPluginDir(processId);
    const paths = files.map((f) => path.posix.join(dir, f.rel));
    const dirs = [...new Set(paths.map((p) => path.posix.dirname(p)))];
    const opts = { user: handle.remoteUser, timeoutMs: 20_000 };

    const mk = await this.docker.exec(handle.container, ['sh', '-c', 'umask 077 && mkdir -p -- "$@"', 'acc-mkdir', ...dirs], opts);
    if (mk.code !== 0) throw new Error(`mkdir failed: ${mk.stderr.trim() || `exit ${mk.code}`}`);
    for (let i = 0; i < files.length; i++) {
      const w = await this.docker.exec(handle.container, ['sh', '-c', 'umask 077 && cat > "$1"', 'acc-write', paths[i]!], {
        ...opts,
        input: files[i]!.content,
      });
      if (w.code !== 0) throw new Error(`writing ${files[i]!.rel} failed: ${w.stderr.trim() || `exit ${w.code}`}`);
    }
    // Each file must have its full size. A cut stream would leave a short file.
    const check = await this.docker.exec(
      handle.container,
      ['sh', '-c', 'for f in "$@"; do wc -c < "$f" || echo missing; done', 'acc-check', ...paths],
      opts,
    );
    const sizes = check.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    const expected = files.map((f) => String(Buffer.byteLength(f.content, 'utf8')));
    if (check.code !== 0 || sizes.join(',') !== expected.join(',')) {
      await this.remove(handle, dir);
      throw new Error('the written files did not match what ACC sent');
    }
    return dir;
  }

  async remove(handle: RuntimeHandle, dir: string): Promise<void> {
    // Only a folder under SKILLS_ROOT, so a bad value can never remove anything else.
    if (!dir.startsWith(`${SKILLS_ROOT}/`) || dir.split('/').includes('..')) return;
    await this.docker.exec(handle.container, ['rm', '-rf', '--', dir], { user: handle.remoteUser, timeoutMs: 20_000 });
  }
}
