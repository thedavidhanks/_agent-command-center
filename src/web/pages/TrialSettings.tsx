// The trial settings on the Settings page (milestone M16, spec section 6.20,
// items 14 and 29). They save at once through PUT /api/settings/trials. The
// page checks each field with the server's limits before it sends, and the
// server checks again.
import { useEffect, useId, useState } from 'react';
import type { TrialSettingsValue } from '../../shared/trials';
import { parseTrialSettings, TRIAL_SETTING_FIELDS, trialSettingsChanges, trialSettingsDraft, type TrialSettingsDraft } from '../lib/trials-logic';
import { trialsApi } from '../trials-api';

type Msg = { text: string; error: boolean } | null;

export function TrialSettingsSection() {
  const [settings, setSettings] = useState<TrialSettingsValue | null>(null);
  const [draft, setDraft] = useState<TrialSettingsDraft | null>(null);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<Msg>(null);
  const id = useId();

  const apply = (s: TrialSettingsValue) => {
    setSettings(s);
    setDraft(trialSettingsDraft(s));
  };

  useEffect(() => {
    trialsApi.settings().then(apply, (e: Error) => setMsg({ text: e.message, error: true }));
  }, []);

  const loaded = settings !== null;
  useEffect(() => {
    if (loaded && location.hash === '#trial-settings') document.getElementById('trial-settings')?.scrollIntoView({ block: 'start' });
  }, [loaded]);

  const save = () => {
    if (!draft || !settings) return;
    const r = parseTrialSettings(draft);
    setErrors(r.errors);
    if (Object.keys(r.errors).length) {
      setMsg({ text: 'Fix the fields marked in red. ACC saved nothing.', error: true });
      return;
    }
    setBusy(true);
    setMsg(null);
    trialsApi
      .saveSettings(r.patch)
      .then((s) => {
        const before = settings;
        apply(s);
        setMsg({ text: trialSettingsChanges(before, s).join(' '), error: false });
      }, (e: Error) => setMsg({ text: e.message, error: true }))
      .finally(() => setBusy(false));
  };

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="trial-settings" id="trial-settings">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Agent trials and the advisor</h2>
        <span className="tag">saves at once</span>
      </div>
      <p className="hint">Trials run agents on several models and grade each run, so they cost money. Trials have their own daily spend limit.</p>
      {draft && (
        <form
          className="form-grid trial-settings-form"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
          noValidate
        >
          {TRIAL_SETTING_FIELDS.map((f) => {
            const err = errors[f.key];
            return (
              <div className="field" key={f.key}>
                <label htmlFor={`${id}-${f.key}`}>{f.label}</label>
                <input
                  id={`${id}-${f.key}`}
                  inputMode={f.integer ? 'numeric' : 'decimal'}
                  value={draft[f.key]}
                  aria-invalid={err ? true : undefined}
                  aria-describedby={`${id}-${f.key}-hint${err ? ` ${id}-${f.key}-err` : ''}`}
                  onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value })}
                />
                <span className="hint" id={`${id}-${f.key}-hint`}>
                  {f.hint}
                </span>
                {err && (
                  <span className="error" id={`${id}-${f.key}-err`}>
                    {err}
                  </span>
                )}
              </div>
            );
          })}
          <label className="choice form-grid-wide">
            <input type="checkbox" checked={draft.advisorEnabled} onChange={(e) => setDraft({ ...draft, advisorEnabled: e.target.checked })} />
            <span>Run the advisor on its weekly schedule</span>
          </label>
          <div className="actions form-grid-actions">
            <button type="submit" className="btn" disabled={busy} data-testid="save-trial-settings">
              Save the trial settings
            </button>
          </div>
        </form>
      )}
      {msg && (
        <p role={msg.error ? 'alert' : 'status'} className={msg.error ? 'error' : 'saved-note'} data-testid="trial-settings-message">
          {msg.text}
        </p>
      )}
    </section>
  );
}
