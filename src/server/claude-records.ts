// Reading the host's Claude conversation records (spec sections 6.2 and 6.15).
//
// Claude names each record folder by turning every character of the session's
// working folder that is not a letter or a digit into a dash. The encoding is
// lossy, so a match by name is confirmed against the cwd field inside the
// .jsonl records (spec section 6.2, item 4).
import { openSync, readSync, closeSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { hostPathsEqual } from './paths.js';

/** Encodes a path the way Claude names its record folders. */
export function encodeRecordFolderName(p: string): string {
  return p.replace(/[^A-Za-z0-9]/g, '-');
}

export interface RecordFile {
  path: string;
  mtimeMs: number;
}

/** An index of record folder names, keyed by lowercase name. */
export class RecordFolderIndex {
  private readonly byLowerName = new Map<string, string[]>();

  constructor(readonly root: string) {
    let entries: string[] = [];
    try {
      entries = readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name);
    } catch {
      // A missing records folder means there are no host conversations.
    }
    for (const name of entries) {
      const key = name.toLowerCase();
      const list = this.byLowerName.get(key) ?? [];
      list.push(name);
      this.byLowerName.set(key, list);
    }
  }

  get folderCount(): number {
    let n = 0;
    for (const list of this.byLowerName.values()) n += list.length;
    return n;
  }

  /** Folder names whose name matches the host path, ignoring case. */
  candidates(hostPath: string): string[] {
    return this.byLowerName.get(encodeRecordFolderName(hostPath).toLowerCase()) ?? [];
  }

  /**
   * Record folders that belong to the host path. A folder belongs when its
   * name matches and one of its recent records has a cwd equal to the path.
   */
  confirmedFolders(hostPath: string): string[] {
    const confirmed: string[] = [];
    for (const name of this.candidates(hostPath)) {
      const folder = path.join(this.root, name);
      const files = listRecordFiles(folder).slice(0, 5);
      if (files.some((f) => {
        const cwd = readRecordCwd(f.path);
        return cwd !== null && hostPathsEqual(cwd, hostPath);
      })) {
        confirmed.push(folder);
      }
    }
    return confirmed;
  }
}

/** The .jsonl files in one record folder, newest first. */
export function listRecordFiles(folder: string): RecordFile[] {
  let names: string[];
  try {
    names = readdirSync(folder).filter((n) => n.endsWith('.jsonl'));
  } catch {
    return [];
  }
  const files: RecordFile[] = [];
  for (const name of names) {
    const p = path.join(folder, name);
    try {
      const st = statSync(p);
      if (st.isFile()) files.push({ path: p, mtimeMs: st.mtimeMs });
    } catch {
      // The file vanished between the listing and the stat.
    }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Reads up to maxBytes from the start of a file and returns whole lines. */
function readHeadLines(file: string, maxBytes: number): string[] {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, 0);
    const text = buf.subarray(0, n).toString('utf8');
    const lines = text.split('\n');
    // The last line may be cut off when the file is longer than maxBytes.
    if (n === maxBytes) lines.pop();
    return lines;
  } catch {
    return [];
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function parseLine(line: string): Record<string, unknown> | null {
  if (!line.trim()) return null;
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The first cwd recorded in a conversation record, or null. */
export function readRecordCwd(file: string, maxBytes = 256 * 1024): string | null {
  for (const line of readHeadLines(file, maxBytes)) {
    const rec = parseLine(line);
    if (rec && typeof rec.cwd === 'string' && rec.cwd) return rec.cwd;
  }
  return null;
}

/** Removes IDE context blocks, such as <ide_opened_file>, from a prompt. */
export function cleanPrompt(text: string): string {
  return text
    .replace(/<(ide_[a-z_]+|system-reminder|command-[a-z-]+|local-command-[a-z-]+)>[\s\S]*?<\/\1>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : ''))
      .join(' ');
  }
  return '';
}

/** The first prompt that Dave typed in a conversation record, or null. */
export function readFirstPrompt(file: string, maxBytes = 256 * 1024): string | null {
  for (const line of readHeadLines(file, maxBytes)) {
    const rec = parseLine(line);
    if (!rec || rec.type !== 'user' || rec.isMeta === true) continue;
    const message = rec.message as { role?: unknown; content?: unknown } | undefined;
    if (!message || message.role !== 'user') continue;
    const text = cleanPrompt(textOf(message.content));
    if (text) return text;
  }
  return null;
}
