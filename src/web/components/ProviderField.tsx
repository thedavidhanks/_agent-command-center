// The three-way "Model provider" choice: a project's own setup, ACC's
// default provider, or a specific Vertex setup (spec section 6.14, item 1).
// Milestone M36a first built this control on the Project settings page.
// Milestone M36b reuses it on the Add project page, in both its Folder tab
// and its Git origin tab, instead of duplicating the markup.
import { useId } from 'react';
import type { ProviderKind } from '../../shared/providers';

export interface ProviderFieldValue {
  kind: ProviderKind;
  projectId: string;
  region: string;
  model: string;
}

export interface ProviderFieldHints {
  own: string;
  default: string;
  vertex: string;
}

export function ProviderField({
  name,
  value,
  onChange,
  hints,
  legendHidden = false,
}: {
  /** The radio group's name, which must be unique on the page. */
  name: string;
  value: ProviderFieldValue;
  onChange: (next: ProviderFieldValue) => void;
  hints: ProviderFieldHints;
  /** True when a heading right above the fieldset already says "Model provider". */
  legendHidden?: boolean;
}) {
  const id = useId();
  const setKind = (kind: ProviderKind) => onChange({ ...value, kind });
  const hint = value.kind === 'own' ? hints.own : value.kind === 'default' ? hints.default : hints.vertex;

  return (
    <fieldset className="field" aria-describedby={`${id}-hint`}>
      <legend className={legendHidden ? 'visually-hidden' : undefined}>Model provider</legend>
      <div className="choice-row choice-col">
        <label className="choice">
          <input type="radio" name={name} checked={value.kind === 'own'} onChange={() => setKind('own')} />
          <span>The project&rsquo;s own setup</span>
        </label>
        <label className="choice">
          <input type="radio" name={name} checked={value.kind === 'default'} onChange={() => setKind('default')} />
          <span>The default provider</span>
        </label>
        <label className="choice">
          <input type="radio" name={name} checked={value.kind === 'vertex'} onChange={() => setKind('vertex')} />
          <span>Another Vertex setup</span>
        </label>
      </div>
      <p className="hint" id={`${id}-hint`}>
        {hint}
      </p>
      {value.kind === 'vertex' && (
        <div className="field-row">
          <div className="field">
            <label htmlFor={`${id}-pid`}>Vertex project</label>
            <input
              id={`${id}-pid`}
              className="mono"
              value={value.projectId}
              onChange={(e) => onChange({ ...value, projectId: e.target.value })}
              placeholder="your-gcp-project"
            />
          </div>
          <div className="field">
            <label htmlFor={`${id}-reg`}>Region</label>
            <input id={`${id}-reg`} className="mono" value={value.region} onChange={(e) => onChange({ ...value, region: e.target.value })} placeholder="global" />
          </div>
          <div className="field">
            <label htmlFor={`${id}-model`}>Model</label>
            <input
              id={`${id}-model`}
              className="mono"
              value={value.model}
              onChange={(e) => onChange({ ...value, model: e.target.value })}
              placeholder="claude-opus-5-5"
            />
          </div>
        </div>
      )}
    </fieldset>
  );
}
