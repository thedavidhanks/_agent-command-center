import { afterEach, describe, expect, it } from 'vitest';
import {
  encodeRecordFolderName,
  listRecordFiles,
  readFirstPrompt,
  readRecordCwd,
  RecordFolderIndex,
} from '../src/server/claude-records.js';
import { makeFixture, type Fixture } from './helpers/fixture.js';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

describe('encodeRecordFolderName', () => {
  it('turns every character that is not a letter or digit into a dash', () => {
    expect(encodeRecordFolderName('c:\\Users\\dave_\\workspace\\claude-convos\\travel-assistant')).toBe(
      'c--Users-dave--workspace-claude-convos-travel-assistant',
    );
    expect(encodeRecordFolderName('c:\\Users\\dave_\\workspace\\_agent-command-center')).toBe(
      'c--Users-dave--workspace--agent-command-center',
    );
    expect(encodeRecordFolderName('/Users/dave/workspace/claude-convos/travel-assistant')).toBe(
      '-Users-dave-workspace-claude-convos-travel-assistant',
    );
    expect(encodeRecordFolderName('/a.b c')).toBe('-a-b-c');
  });
});

describe('RecordFolderIndex', () => {
  let f: Fixture;
  afterEach(() => f.cleanup());

  it('matches folder names without regard to case and confirms the cwd', () => {
    f = makeFixture();
    const host = 'c:\\Users\\dave_\\workspace\\claude-convos\\travel-assistant';
    f.record('C--Users-dave--workspace-claude-convos-travel-assistant', 'a.jsonl', host);
    const index = new RecordFolderIndex(f.records);
    expect(index.candidates(host)).toEqual(['C--Users-dave--workspace-claude-convos-travel-assistant']);
    expect(index.confirmedFolders(host)).toHaveLength(1);
    // The cwd's drive letter case differs from the host path, which is fine.
    expect(index.confirmedFolders('C:\\Users\\dave_\\workspace\\claude-convos\\travel-assistant')).toHaveLength(1);
  });

  it('rejects a name collision whose cwd is a different path', () => {
    f = makeFixture();
    // "claude_convos" and "claude-convos" encode to the same folder name.
    f.record(
      'c--Users-dave--workspace-claude-convos-travel-assistant',
      'a.jsonl',
      'c:\\Users\\dave_\\workspace\\claude_convos\\travel-assistant',
    );
    const index = new RecordFolderIndex(f.records);
    const host = 'c:\\Users\\dave_\\workspace\\claude-convos\\travel-assistant';
    expect(index.candidates(host)).toHaveLength(1);
    expect(index.confirmedFolders(host)).toEqual([]);
    expect(index.confirmedFolders('c:\\Users\\dave_\\workspace\\claude_convos\\travel-assistant')).toHaveLength(1);
  });

  it('rejects a folder whose records carry no cwd', () => {
    f = makeFixture();
    f.record('c--x', 'a.jsonl', null);
    expect(new RecordFolderIndex(f.records).confirmedFolders('c:\\x')).toEqual([]);
  });

  it('treats a missing records folder as empty', () => {
    f = makeFixture();
    const index = new RecordFolderIndex(path.join(f.root, 'nope'));
    expect(index.folderCount).toBe(0);
  });
});

describe('record readers', () => {
  let f: Fixture;
  afterEach(() => f.cleanup());

  it('reads the cwd and the first typed prompt, skipping IDE context', () => {
    f = makeFixture();
    const dir = path.join(f.records, 'r');
    mkdirSync(dir);
    const file = path.join(dir, 'x.jsonl');
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'queue-operation' }),
        'not json',
        JSON.stringify({ type: 'user', cwd: '/w/p', message: { role: 'user', content: [{ type: 'tool_result', content: 'x' }] } }),
        JSON.stringify({
          type: 'user',
          cwd: '/w/p',
          message: {
            role: 'user',
            content: [
              { type: 'text', text: '<ide_opened_file>The user opened a file</ide_opened_file>' },
              { type: 'text', text: 'Plan a  trip\nto Chicago' },
            ],
          },
        }),
      ].join('\n'),
    );
    expect(readRecordCwd(file)).toBe('/w/p');
    expect(readFirstPrompt(file)).toBe('Plan a trip to Chicago');
    expect(listRecordFiles(dir).map((r) => path.basename(r.path))).toEqual(['x.jsonl']);
  });
});
