// Plain previews of an agent's Markdown (spec section 6.16, item 1.9).
import { describe, expect, it } from 'vitest';
import { markdownToText } from '../src/shared/markdown-text.js';
import { closingQuestion } from '../src/server/sessions/summaries.js';

describe('markdownToText', () => {
  it.each([
    ['**Done.** The *fix* is in ~~old~~ `src/app.ts`.', 'Done. The fix is in old src/app.ts.'],
    ['**Run `npm test` now**', 'Run npm test now'],
    ['## Result\n\n- one\n* two\n1. three', 'Result\n\n• one\n• two\n1. three'],
    ['See [the guide](https://example.com/a_(b)) and ![a shot](x.png).', 'See the guide and a shot.'],
    ['> quoted\n\n---\n\nend', 'quoted\n\n\n\nend'],
    ['| a | b |\n|---|:-:|\n| 1 | 2 |', '| a | b |\n\n| 1 | 2 |'],
  ])('drops the marks of %j', (from, to) => expect(markdownToText(from)).toBe(to));

  it('keeps code and plain text exactly', () => {
    expect(markdownToText('Use `**kwargs` in `__init__`.')).toBe('Use **kwargs in __init__.');
    expect(markdownToText('```py\n# not a heading\n- **x**\n```\nBye')).toBe('# not a heading\n- **x**\n\nBye');
    expect(markdownToText('```\nopen **x**')).toBe('open **x**');
    for (const s of ['snake_case_name and 2 * 3 * 4', 'about ~5 files', 'issue #12', 'a - b', 'src/**/*.ts', '\\*']) {
      expect(markdownToText(s)).toBe(s === '\\*' ? '*' : s);
    }
  });

  it('finds a closing question inside bold text and returns it without marks', () => {
    expect(closingQuestion('**Done.**\n\n**Should I commit `a_b`?**\n- yes\n- no')).toEqual({ before: '**Done.**', question: 'Should I commit a_b? • yes • no' });
  });
});
