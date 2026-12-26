// What a permission prompt's call does and why the agent asks (spec section
// 6.7, items 21 to 28).
//
// 1. AgentSays shows the agent's own description at once (item 22).
// 2. AccExplanation shows ACC's own explanation when it arrives. A failure
//    says so, and the prompt still works (items 23 and 24).
// 3. WhyAsked shows the task's title and the agent's last words exactly as
//    the agent wrote them (items 26 and 27).
import type { Prompt } from '../../shared/sessions';

export function AgentSays({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <div className="prompt-says" data-testid="agent-says">
      <span className="prompt-label">The agent says</span>
      <p>{text}</p>
    </div>
  );
}

export function AccExplanation({ prompt }: { prompt: Prompt }) {
  const info = prompt.explanation;
  if (!info || info.state === 'none') return null;
  if (info.state === 'pending') {
    return (
      <div className="prompt-explain is-pending" data-testid="acc-explanation" aria-live="polite">
        <span className="prompt-label">ACC's explanation</span>
        <p className="muted">ACC is explaining this call. You can answer before it arrives.</p>
      </div>
    );
  }
  if (info.state === 'failed' || !info.explanation) {
    return (
      <div className="prompt-explain is-failed" data-testid="acc-explanation" aria-live="polite">
        <span className="prompt-label">ACC's explanation</span>
        <p>
          ACC could not explain this call.{info.error ? ` ${info.error}` : ''} You can still answer the prompt.
        </p>
      </div>
    );
  }
  const e = info.explanation;
  return (
    <div className="prompt-explain" data-testid="acc-explanation" aria-live="polite">
      <span className="prompt-label">ACC's explanation</span>
      <dl className="explain-list">
        <div className="explain-row">
          <dt>Does</dt>
          <dd>{e.does}</dd>
        </div>
        {e.changes && (
          <div className="explain-row">
            <dt>Changes</dt>
            <dd>{e.changes}</dd>
          </div>
        )}
        {e.risks && (
          <div className="explain-row explain-row--risk" data-testid="explain-risks">
            <dt>Risk</dt>
            <dd>{e.risks}</dd>
          </div>
        )}
        {e.mismatch && (
          <div className="explain-row explain-row--mismatch" data-testid="explain-mismatch">
            <dt>Not in the agent's description</dt>
            <dd>{e.mismatch}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

export function WhyAsked({ prompt }: { prompt: Prompt }) {
  const c = prompt.context;
  if (!c) return null;
  return (
    <div className="prompt-why" data-testid="why-asked">
      <span className="prompt-label">Why the agent asks</span>
      {c.title && (
        <p className="prompt-why-title">
          {c.title.kind === 'task' ? 'Task' : 'Conversation'}: <strong>{c.title.text}</strong>
        </p>
      )}
      {c.lastWordsState === 'said' && c.lastWords && (
        <figure className="prompt-why-words">
          <blockquote data-testid="last-words">
            {c.lastWordsClipped && '…'}
            {c.lastWords}
          </blockquote>
          <figcaption className="hint">
            {prompt.agentId ? "The helper's" : "The agent's"} last words before this call, as it wrote them
            {c.lastWordsClipped ? '. ACC kept the end.' : '.'}
          </figcaption>
        </figure>
      )}
      {c.lastWordsState === 'silent' && <p className="muted">The agent gave no reason before this call.</p>}
      {c.lastWordsState === 'unreadable' && (
        <p className="muted">
          ACC can't show the agent's last words, because it could not read the session's transcript.
          {c.unreadableReason ? ` ${c.unreadableReason}` : ''}
        </p>
      )}
    </div>
  );
}
