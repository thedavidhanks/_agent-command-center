// Two small editors of milestone M17. Both change only ACC's database, so
// they save at once and say what changed.
//   1. DescriptionSection edits a project's description and keywords. An edit
//      locks them against the indexer, and Unlock gives them back to it (spec
//      section 6.3, item 5).
//   2. ModelPinFact edits a task's model pin with the model IDs from the
//      settings (spec section 6.20, item 11).
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { Task } from '../../shared/tasks';
import type { Project } from '../../shared/types';
import {
  choiceToPin,
  descriptionDirty,
  keywordsText,
  parseKeywords,
  pinLabel,
  pinSavedSentence,
  pinToChoice,
  type ModelChoice,
} from '../lib/runtime-logic';
import { runtimeApi } from '../runtime-api';
import { tasksApi } from '../tasks-api';

type Note = { text: string; error: boolean } | null;

function NoteLine({ note, testId }: { note: Note; testId: string }) {
  if (!note) return null;
  return (
    <p role={note.error ? 'alert' : 'status'} className={note.error ? 'error' : 'saved-note'} data-testid={testId}>
      {note.text}
    </p>
  );
}

/** The project's description and keywords on the project settings page. */
export function DescriptionSection({ project, onSaved }: { project: Project; onSaved: (p: Project) => void }) {
  const [description, setDescription] = useState(project.description ?? '');
  const [keywords, setKeywords] = useState(keywordsText(project.keywords));
  const [note, setNote] = useState<Note>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();

  // A save or an index run elsewhere brings new stored values.
  useEffect(() => {
    setDescription(project.description ?? '');
    setKeywords(keywordsText(project.keywords));
  }, [project.description, project.keywords]);

  const dirty = descriptionDirty(project, description, keywords);

  const save = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    runtimeApi
      .patchProject(project.id, { description: description.trim(), keywords: parseKeywords(keywords) })
      .then(
        (p) => {
          setNote({ text: 'ACC saved the description and keywords. The indexer will not change them while they stay locked.', error: false });
          onSaved(p);
        },
        (err: Error) => setNote({ text: err.message, error: true }),
      )
      .finally(() => setBusy(false));
  };

  const unlock = () => {
    setBusy(true);
    runtimeApi
      .patchProject(project.id, { descriptionLocked: false })
      .then(
        (p) => {
          setNote({
            text: 'ACC unlocked the description and keywords. The indexer may replace them the next time it describes the project.',
            error: false,
          });
          onSaved(p);
        },
        (err: Error) => setNote({ text: err.message, error: true }),
      )
      .finally(() => setBusy(false));
  };

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="description-section">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Description and keywords</h2>
        <span className="tag">saves at once</span>
      </div>
      <p className="lock-line" data-testid="lock-state">
        {project.descriptionLocked ? (
          <>
            <span className="state-tag state-tag--locked">Locked</span>
            <span>You edited these, so the indexer leaves them alone.</span>
          </>
        ) : (
          <>
            <span className="state-tag">Indexer</span>
            <span>The indexer writes these. Your next edit locks them against it.</span>
          </>
        )}
      </p>
      <form className="description-form" onSubmit={save}>
        <div className="field">
          <label htmlFor={`${id}-desc`}>Description</label>
          <textarea id={`${id}-desc`} value={description} onChange={(e) => setDescription(e.target.value)} rows={4} maxLength={4000} />
        </div>
        <div className="field">
          <label htmlFor={`${id}-kw`}>Keywords</label>
          <textarea
            id={`${id}-kw`}
            value={keywords}
            onChange={(e) => setKeywords(e.target.value)}
            rows={2}
            aria-describedby={`${id}-kw-hint`}
          />
          <p className="hint" id={`${id}-kw-hint`}>
            Separate keywords with commas. Search matches them as related words.
          </p>
        </div>
        <div className="actions">
          <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !dirty} data-testid="save-description">
            Save and lock
          </button>
          {project.descriptionLocked && (
            <button type="button" className="btn btn-sm" onClick={unlock} disabled={busy} data-testid="unlock-description">
              Unlock for the indexer
            </button>
          )}
        </div>
      </form>
      <NoteLine note={note} testId="description-saved" />
    </section>
  );
}

/** The task's model pin as a fact row with an inline editor (spec section 6.20, item 11). */
export function ModelPinFact({ task, onSaved }: { task: Task; onSaved: () => void }) {
  const [choices, setChoices] = useState<ModelChoice[]>([]);
  const [editing, setEditing] = useState(false);
  const [select, setSelect] = useState('');
  const [other, setOther] = useState('');
  const [note, setNote] = useState<Note>(null);
  const [busy, setBusy] = useState(false);
  const id = useId();
  const changeRef = useRef<HTMLButtonElement | null>(null);
  const selectRef = useRef<HTMLSelectElement | null>(null);

  useEffect(() => {
    runtimeApi.modelChoices().then(setChoices, () => setChoices([]));
  }, []);

  const open = () => {
    const c = pinToChoice(task.modelPin, choices);
    setSelect(c.select);
    setOther(c.other);
    setNote(null);
    setEditing(true);
    requestAnimationFrame(() => selectRef.current?.focus());
  };
  const close = () => {
    setEditing(false);
    requestAnimationFrame(() => changeRef.current?.focus());
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  };

  const next = choiceToPin(select, other);
  const save = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    tasksApi
      .update(task.id, { modelPin: next })
      .then(
        () => {
          setNote({ text: pinSavedSentence(next, choices), error: false });
          close();
          onSaved();
        },
        (err: Error) => setNote({ text: err.message, error: true }),
      )
      .finally(() => setBusy(false));
  };

  return (
    <div className="facts-row facts-row--pin" data-testid="model-pin">
      <dt>Model pin</dt>
      <dd>
        {!editing ? (
          <span className="pin-value">
            <span className={task.modelPin ? 'mono' : 'muted'} data-testid="model-pin-value">
              {pinLabel(task.modelPin, choices)}
            </span>
            <button type="button" ref={changeRef} className="btn btn-sm btn-quiet" onClick={open} aria-label="Change the model pin" data-testid="change-pin">
              Change
            </button>
          </span>
        ) : (
          <form className="pin-form" onSubmit={save} onKeyDown={onKey} data-testid="pin-form">
            <label htmlFor={`${id}-pin`} className="visually-hidden">
              Model pin
            </label>
            <select id={`${id}-pin`} ref={selectRef} value={select} onChange={(e) => setSelect(e.target.value)} aria-describedby={`${id}-pin-hint`}>
              <option value="">No pin</option>
              {choices.map((c) => (
                <option key={c.alias} value={c.alias}>
                  {c.label} ({c.model})
                </option>
              ))}
              <option value="other">Another model ID…</option>
            </select>
            {select === 'other' && (
              <>
                <label htmlFor={`${id}-other`} className="visually-hidden">
                  Model ID
                </label>
                <input id={`${id}-other`} className="mono" value={other} onChange={(e) => setOther(e.target.value)} placeholder="claude-opus-5-5" maxLength={100} />
              </>
            )}
            <button type="submit" className="btn btn-sm btn-primary" disabled={busy || (select === 'other' && !other.trim()) || next === task.modelPin} data-testid="save-pin">
              Save the pin
            </button>
            <button type="button" className="btn btn-sm btn-quiet" onClick={close}>
              Cancel
            </button>
            <p className="hint pin-hint" id={`${id}-pin-hint`}>
              A pin overrides the model rules. It applies to conversations that start after you save it. A pin of Opus, Sonnet, or Haiku follows the model IDs
              in Settings.
            </p>
          </form>
        )}
        <NoteLine note={note} testId="pin-saved" />
      </dd>
    </div>
  );
}
