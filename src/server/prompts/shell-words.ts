// A small shell tokenizer for the baseline check (spec section 6.7, item 18).
//
// It splits a command line into simple commands and each simple command into
// words. It understands single quotes, double quotes, backslash escapes,
// command separators, pipes, subshells, and command substitution. It also
// knows the shell's reserved words, such as `if`, `then`, `do`, and `for`, so
// the command after a keyword is found. It does not expand variables, braces,
// or globs. The baseline check uses it to find `git push`, `gh pr merge`, and
// Salesforce deploys inside a longer command.

/** One simple command, such as `git push origin main`, as a list of words. */
export type SimpleCommand = string[];

/**
 * Reserved words that come before a command, or that end a compound command.
 * Bash knows them only as the first word of a command and only unquoted. The
 * tokenizer drops them, so `if true; then git push; fi` yields `git push`.
 */
const KEYWORDS_BEFORE_COMMAND = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'esac', '!', 'coproc', '{', '}']);

/**
 * Reserved words whose header is not a command, such as `for b in main` or
 * `case $x in`. The tokenizer drops the header up to the next separator.
 */
const HEADER_KEYWORDS = new Set(['for', 'select', 'case', 'function']);

/**
 * Splits a command line into simple commands.
 *
 * Text inside `$(...)`, backticks, and `<(...)` is returned as extra simple
 * commands, so a push hidden in a substitution is still found.
 */
export function splitCommands(line: string): SimpleCommand[] {
  const out: SimpleCommand[] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  /** The word used quotes, an escape, or a substitution, so it can't be a keyword. */
  let quoted = false;
  /** The rest of the command is a `for` or `case` header. */
  let header = false;
  const nested: string[] = [];

  const endWord = () => {
    if (inWord && !header) {
      if (words.length === 0 && !quoted && KEYWORDS_BEFORE_COMMAND.has(word)) {
        // The next word is the command.
      } else if (words.length === 0 && !quoted && HEADER_KEYWORDS.has(word)) {
        header = true;
      } else {
        words.push(word);
      }
    }
    word = '';
    inWord = false;
    quoted = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) out.push(words);
    words = [];
    header = false;
  };

  let i = 0;
  const n = line.length;
  while (i < n) {
    const c = line[i]!;

    if (c === '\\') {
      // A backslash-newline joins lines. Any other escaped character is literal.
      if (line[i + 1] === '\n') {
        i += 2;
        continue;
      }
      if (i + 1 < n) {
        word += line[i + 1];
        inWord = true;
        quoted = true;
      }
      i += 2;
      continue;
    }

    if (c === "'") {
      const close = line.indexOf("'", i + 1);
      const end = close === -1 ? n : close;
      word += line.slice(i + 1, end);
      inWord = true;
      quoted = true;
      i = end + 1;
      continue;
    }

    if (c === '"') {
      i++;
      quoted = true;
      while (i < n && line[i] !== '"') {
        if (line[i] === '\\' && i + 1 < n && '"\\$`\n'.includes(line[i + 1]!)) {
          if (line[i + 1] !== '\n') word += line[i + 1];
          i += 2;
          continue;
        }
        if (line[i] === '$' && line[i + 1] === '(') {
          const end = findClosingParen(line, i + 1);
          nested.push(line.slice(i + 2, end));
          word += line.slice(i, end + 1);
          i = end + 1;
          continue;
        }
        if (line[i] === '`') {
          const close = line.indexOf('`', i + 1);
          const end = close === -1 ? n : close;
          nested.push(line.slice(i + 1, end));
          word += line.slice(i, end + 1);
          i = end + 1;
          continue;
        }
        word += line[i];
        i++;
      }
      inWord = true;
      i++;
      continue;
    }

    if ((c === '$' || c === '<' || c === '>') && line[i + 1] === '(') {
      const end = findClosingParen(line, i + 1);
      nested.push(line.slice(i + 2, end));
      word += line.slice(i, end + 1);
      inWord = true;
      quoted = true;
      i = end + 1;
      continue;
    }

    if (c === '`') {
      const close = line.indexOf('`', i + 1);
      const end = close === -1 ? n : close;
      nested.push(line.slice(i + 1, end));
      word += line.slice(i, end + 1);
      inWord = true;
      quoted = true;
      i = end + 1;
      continue;
    }

    if (c === '#' && !inWord) {
      // A comment runs to the end of the line.
      const nl = line.indexOf('\n', i);
      i = nl === -1 ? n : nl;
      continue;
    }

    if (c === ';' || c === '&' || c === '|' || c === '\n' || c === '(' || c === ')' || c === '{' || c === '}') {
      // Braces only group when they stand alone, so `{a,b}` stays a word.
      if ((c === '{' || c === '}') && inWord) {
        word += c;
        i++;
        continue;
      }
      if ((c === '{' || c === '}') && i + 1 < n && !/\s|;/.test(line[i + 1]!)) {
        word += c;
        inWord = true;
        i++;
        continue;
      }
      endCommand();
      i++;
      continue;
    }

    if (c === '<' || c === '>') {
      // Redirections end the word before them. The target is skipped.
      endWord();
      i++;
      while (i < n && (line[i] === '>' || line[i] === '&' || line[i] === '<')) i++;
      while (i < n && /[ \t]/.test(line[i]!)) i++;
      // Skip the redirection target word.
      while (i < n && !/[\s;&|()<>]/.test(line[i]!)) i++;
      continue;
    }

    if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i++;
      continue;
    }

    word += c;
    inWord = true;
    i++;
  }
  endCommand();

  for (const inner of nested) out.push(...splitCommands(inner));
  return out;
}

/** Returns the index of the parenthesis that closes the one at `open`. */
function findClosingParen(line: string, open: number): number {
  let depth = 0;
  for (let i = open; i < line.length; i++) {
    const c = line[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (c === "'") {
      const close = line.indexOf("'", i + 1);
      if (close === -1) return line.length;
      i = close;
      continue;
    }
    if (c === '(') depth++;
    if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return line.length;
}
