// Shows an agent's Markdown as formatted text (spec section 6.16, items 1 to 3).
//
// Agent text can repeat words from a web page or a file, so it is not trusted:
//
// 1. Raw HTML shows as plain text, which is react-markdown's default.
// 2. An image shows as a link. Loading it would send a request, and whatever
//    its address holds, to another server without a click.
// 3. Only web and mail addresses become links. A path such as src/app.ts has
//    no page in ACC, so it stays text, and its tooltip shows the target.
import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';

function SafeLink({ href, children }: { href?: string; children?: React.ReactNode }) {
  if (!href || !/^(https?:|mailto:)/i.test(href)) return <span title={href || undefined}>{children}</span>;
  return (
    <a href={href} title={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  );
}

// The page's own headings are levels 1 and 2, so an agent's headings start at level 3.
const components: Components = {
  h1: ({ children }) => <h3 className="md-h1">{children}</h3>,
  h2: ({ children }) => <h4 className="md-h2">{children}</h4>,
  h3: ({ children }) => <h5 className="md-h3">{children}</h5>,
  h4: ({ children }) => <h6 className="md-h3">{children}</h6>,
  h5: ({ children }) => <h6 className="md-h3">{children}</h6>,
  a: ({ href, children }) => <SafeLink href={href}>{children}</SafeLink>,
  img: ({ src, alt }) => <SafeLink href={typeof src === 'string' ? src : undefined}>{alt || 'Image'}</SafeLink>,
  pre: ({ children }) => <pre className="code-block">{children}</pre>,
  table: ({ children }) => (
    <div className="md-table" role="group" aria-label="Table" tabIndex={0}>
      <table className="table">{children}</table>
    </div>
  ),
  // A task list's checkbox. Dave can't change it, so it is a mark and not a control.
  input: ({ checked }) => (
    <span role="img" aria-label={checked ? 'Done' : 'Not done'}>
      {checked ? '☑' : '☐'}
    </span>
  ),
};

// One tilde often means "about", as in "~5 files", so only two strike text out.
// A single line break stays a line break, as in Claude Code's terminal.
const plugins: React.ComponentProps<typeof ReactMarkdown>['remarkPlugins'] = [[remarkGfm, { singleTilde: false }], remarkBreaks];

/** Memoized, because a long conversation renders again with each new message. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={plugins} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
