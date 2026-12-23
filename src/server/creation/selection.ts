// Turns chosen catalog items into Claude Code settings (spec section 6.12,
// item 2). Project creation and the project settings page both use it.
//
// Only approved items may be chosen. Claude Code installs whole plugins, so
// a chosen skill, agent, or plugin MCP server enables its plugin, and that
// plugin must be approved too. A user-level MCP server is copied into
// .mcp.json. Its env and header values never leave Dave's config: ACC writes
// "${NAME}" placeholders, which Claude Code fills from the environment.
import type { CatalogItem } from '../../shared/catalog.js';
import type { CatalogService } from '../catalog/service.js';

export interface Selection {
  /** Plugin keys such as "github-workflow@github-workflows". */
  plugins: string[];
  /** Marketplace name to its source, for extraKnownMarketplaces. */
  marketplaces: Record<string, { source: Record<string, unknown> }>;
  /** Server name to its .mcp.json entry. */
  mcpServers: Record<string, Record<string, unknown>>;
  /** Agents that ACC owns, from an agent trial (spec section 6.20, item 19). Creation writes each as `.claude/agents/<name>.md`. */
  accAgents: { name: string; content: string }[];
  warnings: string[];
  problems: string[];
}

function describe(item: CatalogItem): string {
  const kind = item.kind === 'mcp_server' ? 'MCP server' : item.kind;
  return `the ${kind} "${item.name}" (${item.key})`;
}

/** An environment variable name for a header placeholder. */
function headerEnvName(server: string, header: string): string {
  return `${server}_${header}`.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/** Builds the .mcp.json entry for a user-level MCP server from its catalog details. */
export function mcpEntry(item: CatalogItem, warnings: string[]): Record<string, unknown> {
  const d = item.details;
  const entry: Record<string, unknown> = {};
  if (d.transport === 'http' || d.transport === 'sse') {
    entry.type = d.transport;
    entry.url = d.url ?? '';
    if (d.headerNames && d.headerNames.length > 0) {
      const headers: Record<string, string> = {};
      for (const h of d.headerNames) headers[h] = `\${${headerEnvName(item.name, h)}}`;
      entry.headers = headers;
      warnings.push(
        `The MCP server "${item.name}" needs these environment variables in the project's container: ${Object.values(headers).map((v) => v.slice(2, -1)).join(', ')}.`,
      );
    }
  } else {
    entry.command = d.command ?? '';
    entry.args = d.args ?? [];
    if ((d.args ?? []).some((a) => a.includes('<hidden>'))) {
      warnings.push(`The MCP server "${item.name}" had a secret in its arguments. ACC wrote <hidden> instead, so edit .mcp.json before the server can start.`);
    }
  }
  if (d.envNames && d.envNames.length > 0) {
    const env: Record<string, string> = {};
    for (const n of d.envNames) env[n] = `\${${n}}`;
    entry.env = env;
    warnings.push(`The MCP server "${item.name}" reads these environment variables, which ACC does not copy: ${d.envNames.join(', ')}.`);
  }
  return entry;
}

/** Resolves catalog keys into plugins, marketplaces, and MCP servers. */
export function resolveSelection(catalog: CatalogService, keys: string[]): Selection {
  const out: Selection = { plugins: [], marketplaces: {}, mcpServers: {}, accAgents: [], warnings: [], problems: [] };
  const unique = [...new Set(keys.map((k) => String(k).trim()).filter(Boolean))];
  const items = catalog.getByKeys(unique);
  const addPlugin = (pluginKey: string, via: CatalogItem | null) => {
    const plugin = items.get(pluginKey) ?? catalog.getByKeys([pluginKey]).get(pluginKey);
    if (!plugin || plugin.kind !== 'plugin') {
      out.problems.push(`The catalog has no plugin "${pluginKey}".`);
      return;
    }
    if (!plugin.present) out.problems.push(`The last catalog scan did not find ${describe(plugin)}.`);
    if (plugin.reviewState !== 'approved') {
      out.problems.push(
        via
          ? `${capital(describe(via))} needs its plugin "${plugin.name}", which is ${plugin.reviewState}. Approve the plugin first.`
          : `${capital(describe(plugin))} is ${plugin.reviewState}. Only approved items can be chosen.`,
      );
      return;
    }
    if (out.plugins.includes(plugin.key)) return;
    out.plugins.push(plugin.key);
    if (plugin.marketplace) {
      const source = plugin.details.marketplaceSource;
      if (source && typeof source === 'object') out.marketplaces[plugin.marketplace] = { source };
      else out.warnings.push(`ACC does not know where the marketplace "${plugin.marketplace}" comes from, so settings.json can't name it.`);
    }
    // Claude Code can't turn off one skill or agent of a plugin. Name the
    // parts that Dave has not approved.
    const children = catalog.list({ plugin: plugin.key });
    const notApproved = children.filter((c) => c.reviewState !== 'approved');
    const rejected = notApproved.filter((c) => c.reviewState === 'rejected');
    if (rejected.length > 0) {
      out.warnings.push(`The plugin "${plugin.name}" includes rejected items: ${rejected.map((c) => c.name).join(', ')}. Claude Code can't turn off one part of a plugin.`);
    }
    const unreviewed = notApproved.length - rejected.length;
    if (unreviewed > 0) out.warnings.push(`The plugin "${plugin.name}" includes ${unreviewed} unreviewed skills, agents, or MCP servers.`);
  };

  for (const key of unique) {
    const item = items.get(key);
    if (!item) {
      out.problems.push(`The catalog has no item "${key}".`);
      continue;
    }
    if (item.reviewState !== 'approved') {
      out.problems.push(`${capital(describe(item))} is ${item.reviewState}. Only approved items can be chosen.`);
      continue;
    }
    if (!item.present) {
      out.problems.push(`The last catalog scan did not find ${describe(item)}.`);
      continue;
    }
    if (item.kind === 'plugin') addPlugin(item.key, null);
    else if (item.pluginKey) addPlugin(item.pluginKey, item);
    else if (item.kind === 'mcp_server') out.mcpServers[item.name] = mcpEntry(item, out.warnings);
    else if (item.kind === 'agent' && item.details.accAgent) out.accAgents.push({ name: item.name, content: accAgentFile(item.name, item.details.accAgent) });
    else out.problems.push(`ACC can't install ${describe(item)}.`);
  }
  return out;
}

function capital(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The `.claude/agents/<name>.md` file of an agent that ACC owns. */
export function accAgentFile(name: string, a: NonNullable<CatalogItem['details']['accAgent']>): string {
  const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim();
  const lines = ['---', `name: ${name}`, `description: ${JSON.stringify(oneLine(a.description))}`];
  if (a.tools?.length) lines.push(`tools: ${a.tools.join(', ')}`);
  if (a.model) lines.push(`model: ${a.model}`);
  lines.push('---', '', a.prompt.trim(), '');
  return lines.join('\n');
}
