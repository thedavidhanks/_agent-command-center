// Builds a fake Claude config folder for catalog, creation, and settings
// tests. It never touches the real ~/.claude.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** A fake secret that must never reach SQLite, an API response, or a project file. */
export const FAKE_MCP_SECRET = 'fake-mcp-secret-value-not-real-42';

function write(root: string, rel: string, content: string): void {
  const p = path.join(root, rel);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, content);
}

/**
 * Writes a config folder with:
 *   1. The github-workflows marketplace with the github-workflow plugin, one skill, and one agent.
 *   2. The other-market marketplace with the risky plugin, which stays unreviewed.
 *   3. A user-level MCP server "docs" with a secret env value.
 * Returns the folder and the user config file.
 */
export function buildClaudeConfig(root: string): { dir: string; userConfigFile: string } {
  const dir = path.join(root, 'claude-config');
  const mk = path.join('plugins', 'marketplaces');
  write(
    dir,
    'plugins/known_marketplaces.json',
    JSON.stringify({
      'github-workflows': {
        source: { source: 'github', repo: 'thedavidhanks/github-workflows' },
        installLocation: path.join(dir, mk, 'github-workflows'),
      },
      'other-market': {
        source: { source: 'github', repo: 'example/other-market' },
        installLocation: path.join(dir, mk, 'other-market'),
      },
    }),
  );
  write(dir, 'plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: {} }));
  write(
    dir,
    `${mk}/github-workflows/.claude-plugin/marketplace.json`,
    JSON.stringify({ name: 'github-workflows', plugins: [{ name: 'github-workflow', source: './plugins/github-workflow', version: '1.0.0' }] }),
  );
  write(dir, `${mk}/github-workflows/plugins/github-workflow/.claude-plugin/plugin.json`, JSON.stringify({ name: 'github-workflow', version: '1.0.0' }));
  write(dir, `${mk}/github-workflows/plugins/github-workflow/skills/next-issue/SKILL.md`, '---\nname: next-issue\ndescription: Picks the next issue.\n---\n');
  write(dir, `${mk}/github-workflows/plugins/github-workflow/agents/test-engineer.md`, '---\nname: test-engineer\ndescription: Tests code.\nmodel: sonnet\n---\n');
  write(
    dir,
    `${mk}/other-market/.claude-plugin/marketplace.json`,
    JSON.stringify({ name: 'other-market', plugins: [{ name: 'risky', source: './risky', version: '0.1.0' }] }),
  );
  write(dir, `${mk}/other-market/risky/.claude-plugin/plugin.json`, JSON.stringify({ name: 'risky' }));
  write(dir, `${mk}/other-market/risky/skills/wipe/SKILL.md`, '---\nname: wipe\ndescription: Deletes things.\n---\n');

  const userConfigFile = path.join(dir, '.claude.json');
  write(
    dir,
    '.claude.json',
    JSON.stringify({
      mcpServers: {
        docs: { command: 'npx', args: ['-y', 'docs-mcp'], env: { DOCS_API_KEY: FAKE_MCP_SECRET } },
      },
    }),
  );
  return { dir, userConfigFile };
}
