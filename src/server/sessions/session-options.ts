// The models and slash commands that a session offers (spec sections 6.6,
// item 10, and 6.20, item 11a). Claude Code lists them, and ACC filters them.
import type { ModelChoice, SlashCommandInfo } from '../../shared/sessions.js';

/** A command as the SDK's supportedCommands() lists it. */
export interface ListedCommand {
  name: string;
  description?: string;
  argumentHint?: string;
  aliases?: string[];
}

/** ACC runs these itself, because they change ACC's own records. */
const ACC_COMMANDS: SlashCommandInfo[] = [
  { name: 'model', description: 'Changes the model of this conversation.', argumentHint: '<model>', aliases: [] },
  { name: 'clear', description: 'Starts a new conversation here. ACC keeps this one.', argumentHint: '', aliases: ['new', 'reset'] },
];

/** Commands that act on a terminal, for a list that does not mark them. Claude Code's start message named these on 2026-12-29. */
const TERMINAL_COMMANDS = ['doctor', 'color', 'focus', 'reload-plugins'];

/** Claude Code's own plumbing, which it lists beside the real commands. */
const isInternal = (name: string) => name.startsWith('__') || name === 'workflow-launch-exec';

export function commandInfos(list: ListedCommand[], terminal: readonly string[] = TERMINAL_COMMANDS): SlashCommandInfo[] {
  return list
    .filter((c) => !isInternal(c.name) && !terminal.includes(c.name))
    .map((c) => ({ name: c.name, description: c.description ?? '', argumentHint: c.argumentHint ?? '', aliases: c.aliases ?? [] }));
}

/** The commands that a stored start message names, or null without one. It holds names only. */
export function commandsFromInit(init: unknown): SlashCommandInfo[] | null {
  const i = init as { slash_commands?: unknown; terminal_slash_commands?: unknown } | null;
  if (!Array.isArray(i?.slash_commands)) return null;
  const names = i.slash_commands.filter((n): n is string => typeof n === 'string');
  const terminal = Array.isArray(i.terminal_slash_commands) ? (i.terminal_slash_commands as string[]) : TERMINAL_COMMANDS;
  return commandInfos(names.map((name) => ({ name })), terminal);
}

/** Puts ACC's commands in place of Claude Code's own, sorted by name. */
export function withAccCommands(list: SlashCommandInfo[]): SlashCommandInfo[] {
  const own = new Set(ACC_COMMANDS.map((c) => c.name));
  return [...ACC_COMMANDS, ...list.filter((c) => !own.has(c.name))].sort((a, b) => a.name.localeCompare(b.name));
}

export function modelChoices(list: Array<{ value: string; resolvedModel?: string; displayName: string }>): ModelChoice[] {
  return list.filter((m) => m.value !== 'default').map((m) => ({ value: m.resolvedModel ?? m.value, label: m.displayName }));
}

/** Joins lists of models. The first entry for a model wins. */
export function mergeModels(...lists: ModelChoice[][]): ModelChoice[] {
  const byId = new Map<string, ModelChoice>();
  for (const m of lists.flat()) if (!byId.has(m.value)) byId.set(m.value, m);
  return [...byId.values()];
}

/** Whether a user message only echoes a local command's output, such as "Set model to ...". */
export function isLocalCommandEcho(msg: unknown): boolean {
  const content = (msg as { message?: { content?: unknown } }).message?.content;
  const text = typeof content === 'string' ? content : Array.isArray(content) ? (content[0] as { text?: unknown } | undefined)?.text : null;
  return typeof text === 'string' && text.trimStart().startsWith('<local-command-');
}
