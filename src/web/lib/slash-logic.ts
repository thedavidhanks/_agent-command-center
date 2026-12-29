// Slash commands in the message box (spec section 6.6, item 10). The functions
// are pure, so the Vitest suite checks them without a browser.
import type { SlashCommandInfo } from '../../shared/sessions.js';

/** What Dave typed after the slash while he still types the command's name, or null. */
export function slashQuery(text: string): string | null {
  return /^\/([\w:-]*)$/.exec(text)?.[1] ?? null;
}

/** Splits "/model opus" into its name and argument. A path such as "/src/app.ts" is no command. */
export function parseSlash(text: string): { name: string; args: string } | null {
  const m = /^\/([\w:-]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? { name: m[1]!, args: (m[2] ?? '').trim() } : null;
}

/** Names that start with the query come first, then names that contain it. */
export function matchCommands(commands: SlashCommandInfo[], query: string): SlashCommandInfo[] {
  const q = query.toLowerCase();
  const names = (c: SlashCommandInfo) => [c.name, ...c.aliases].map((n) => n.toLowerCase());
  const starts = commands.filter((c) => names(c).some((n) => n.startsWith(q)));
  const contains = commands.filter((c) => !starts.includes(c) && names(c).some((n) => n.includes(q)));
  return [...starts, ...contains];
}

/** The commands that ACC runs itself, or null when the text goes to the agent. */
export function accCommand(text: string): { run: 'model'; model: string } | { run: 'clear' } | null {
  const s = parseSlash(text);
  if (!s) return null;
  if (s.name === 'model') return { run: 'model', model: s.args };
  return ['clear', 'new', 'reset'].includes(s.name) ? { run: 'clear' } : null;
}
