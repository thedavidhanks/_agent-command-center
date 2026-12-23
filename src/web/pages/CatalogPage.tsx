// The catalog page (spec sections 6.12 items 1 to 3, and 6.16 item 6). It
// lists every plugin with its skills, agents, and MCP servers, plus the MCP
// servers in Claude's config, each with its review state. Dave approves or
// rejects each item, and only approved items reach the new project form. The
// right column holds the permission bundles.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { CatalogItem, CatalogScanResult, PermissionBundle, ReviewState } from '../../shared/catalog';
import { subscribeEvents } from '../api';
import { RefreshIcon } from '../components/icons';
import { localTime, plural } from '../lib/format';
import {
  countByState,
  groupCatalog,
  KIND_LABEL,
  parseRules,
  rulesText,
  STATE_LABEL,
  type CatalogFilterState,
  type KindFilter,
  type StateFilter,
} from '../lib/phase3-logic';
import { catalogApi, HttpError, type RuleCheck } from '../phase3-api';

const STATES: { value: StateFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'unreviewed', label: 'Unreviewed' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
];
const KINDS: { value: KindFilter; label: string }[] = [
  { value: 'all', label: 'All kinds' },
  { value: 'plugin', label: 'Plugins' },
  { value: 'skill', label: 'Skills' },
  { value: 'agent', label: 'Agents' },
  { value: 'mcp_server', label: 'MCP servers' },
];

function scanSentence(r: CatalogScanResult): string {
  const parts = [`The scan found ${plural(r.added, 'new item')}`, `updated ${r.updated}`, `and marked ${r.missing} as missing.`];
  let s = `${parts[0]}, ${parts[1]}, ${parts[2]}`;
  if (r.seededApproved.length) s += ` It approved ${r.seededApproved.join(' and ')} as the first approved plugins.`;
  return s;
}

function ReviewButtons({ item, busy, onReview }: { item: CatalogItem; busy: boolean; onReview: (i: CatalogItem, s: ReviewState) => void }) {
  return (
    <div className="review-actions" role="group" aria-label={`Review ${item.name}`}>
      {item.reviewState !== 'approved' && (
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onReview(item, 'approved')} aria-label={`Approve ${item.name}`}>
          Approve
        </button>
      )}
      {item.reviewState !== 'rejected' && (
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => onReview(item, 'rejected')} aria-label={`Reject ${item.name}`}>
          Reject
        </button>
      )}
      {item.reviewState !== 'unreviewed' && (
        <button type="button" className="btn btn-sm btn-quiet" disabled={busy} onClick={() => onReview(item, 'unreviewed')} aria-label={`Mark unreviewed: ${item.name}`}>
          Mark unreviewed
        </button>
      )}
    </div>
  );
}

function ItemMeta({ item }: { item: CatalogItem }) {
  const d = item.details;
  return (
    <span className="strip-meta">
      <span className="tag">{KIND_LABEL[item.kind]}</span>
      {item.marketplace && item.kind === 'plugin' && <span>from {item.marketplace}</span>}
      {item.version && <span>version {item.version}</span>}
      {item.kind === 'plugin' && d.installed && <span>installed</span>}
      {item.kind === 'agent' && d.model && <span>model {d.model}</span>}
      {item.kind === 'mcp_server' && (d.command || d.url) && (
        <code className="code-inline">{d.command ? [d.command, ...(d.args ?? [])].join(' ') : d.url}</code>
      )}
      {item.kind === 'mcp_server' && d.envNames && d.envNames.length > 0 && <span>needs {d.envNames.join(', ')}</span>}
      {!item.present && <span className="tag tag--warn">missing from the last scan</span>}
      {item.reviewedAt && <span>reviewed {localTime(item.reviewedAt)}</span>}
    </span>
  );
}

function ChildRow({ item, busy, onReview }: { item: CatalogItem; busy: boolean; onReview: (i: CatalogItem, s: ReviewState) => void }) {
  return (
    <li className="catalog-child" data-testid="catalog-item">
      <span className={`state-tag state-tag--${item.reviewState}`}>{STATE_LABEL[item.reviewState]}</span>
      <div className="catalog-child-main">
        <span className="catalog-child-name">
          {item.name} <span className="hint">{KIND_LABEL[item.kind].toLowerCase()}</span>
        </span>
        {item.description && <span className="catalog-desc">{item.description}</span>}
        {item.kind === 'mcp_server' && <ItemMeta item={item} />}
      </div>
      <ReviewButtons item={item} busy={busy} onReview={onReview} />
    </li>
  );
}

function ItemStrip({
  item,
  childItems,
  showChildren,
  onToggleChildren,
  busy,
  onReview,
}: {
  item: CatalogItem;
  childItems: CatalogItem[];
  showChildren: boolean;
  onToggleChildren?: () => void;
  busy: boolean;
  onReview: (i: CatalogItem, s: ReviewState) => void;
}) {
  const d = item.details;
  const counts =
    item.kind === 'plugin'
      ? [
          d.skills?.length ? plural(d.skills.length, 'skill') : null,
          d.agents?.length ? plural(d.agents.length, 'agent') : null,
          d.mcpServers?.length ? plural(d.mcpServers.length, 'MCP server') : null,
        ].filter((x): x is string => x !== null)
      : [];
  return (
    <li className={`strip strip--review strip--review-${item.reviewState}${item.present ? '' : ' is-missing'}`} data-testid="catalog-item">
      <span className="strip-kind">{STATE_LABEL[item.reviewState]}</span>
      <div className="strip-main strip-main--static">
        <span className="strip-title">{item.name}</span>
        {item.description && <span className="catalog-desc">{item.description}</span>}
        <ItemMeta item={item} />
        {item.kind === 'plugin' && counts.length > 0 && onToggleChildren && (
          <span className="strip-meta">
            <button type="button" className="link" aria-expanded={showChildren} onClick={onToggleChildren}>
              {showChildren ? 'Hide' : 'Show'} {counts.join(', ')}
            </button>
          </span>
        )}
      </div>
      <div className="strip-side">
        <ReviewButtons item={item} busy={busy} onReview={onReview} />
      </div>
      {showChildren && childItems.length > 0 && (
        <div className="strip-body">
          <ul className="catalog-children" aria-label={`Items inside ${item.name}`}>
            {childItems.map((c) => (
              <ChildRow key={c.id} item={c} busy={busy} onReview={onReview} />
            ))}
          </ul>
        </div>
      )}
    </li>
  );
}

function CatalogPanel() {
  const [items, setItems] = useState<CatalogItem[] | null>(null);
  const [lastScan, setLastScan] = useState<CatalogScanResult | null>(null);
  const [filter, setFilter] = useState<CatalogFilterState>({ state: 'all', kind: 'all', q: '' });
  const [includeMissing, setIncludeMissing] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean; warnings?: string[] } | null>(null);
  const id = useId();

  const load = useCallback(() => {
    catalogApi.list(includeMissing).then(
      (r) => {
        setItems(r.items);
        setLastScan(r.lastScan);
      },
      (e: Error) => setMessage({ text: e.message, error: true }),
    );
  }, [includeMissing]);

  useEffect(() => {
    load();
    return subscribeEvents((e) => {
      if (e.type === 'catalog.scanned' || e.type === 'catalog.reviewed') load();
    });
  }, [load]);

  const review = (item: CatalogItem, state: ReviewState) => {
    setBusy(true);
    catalogApi.review(item.id, state).then(
      (updated) => {
        setItems((list) => list?.map((i) => (i.id === updated.id ? updated : i)) ?? null);
        setMessage({ text: `${item.name} is now ${STATE_LABEL[state].toLowerCase()}.`, error: false });
      },
      (e: Error) => setMessage({ text: e.message, error: true }),
    ).finally(() => setBusy(false));
  };

  const rescan = () => {
    setScanning(true);
    catalogApi.scan().then(
      (r) => {
        setMessage({ text: scanSentence(r), error: false, warnings: r.warnings });
        load();
      },
      (e: Error) => setMessage({ text: e.message, error: true }),
    ).finally(() => setScanning(false));
  };

  const groups = useMemo(() => (items ? groupCatalog(items, filter) : []), [items, filter]);
  const counts = items ? countByState(items) : null;
  const filtering = filter.q.trim() !== '' || filter.state !== 'all';

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="catalog-panel">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Plugins, skills, agents, and MCP servers</h2>
        {counts && (
          <span className="panel-sub">
            {counts.unreviewed} unreviewed, {counts.approved} approved, {counts.rejected} rejected
          </span>
        )}
        <div className="panel-tools">
          <span className="hint">{lastScan ? `Scanned ${localTime(lastScan.scannedAt)}` : 'Not scanned in this run yet'}</span>
          <button type="button" className="btn btn-sm" onClick={rescan} disabled={scanning}>
            <RefreshIcon /> {scanning ? 'Scanning…' : 'Rescan'}
          </button>
        </div>
      </div>
      <p className="hint">
        Only approved items appear in the new project form. A skill, an agent, or a plugin's MCP server also needs its plugin approved, because
        Claude Code turns on a whole plugin at once. A rescan never changes a review state.
      </p>
      <div className="filters" role="search" aria-label="Filter the catalog">
        <div className="segmented" role="group" aria-label="Review state">
          {STATES.map((s) => (
            <button key={s.value} type="button" aria-pressed={filter.state === s.value} onClick={() => setFilter({ ...filter, state: s.value })}>
              {s.label}
              {counts && s.value !== 'all' && <span className="seg-count">{counts[s.value]}</span>}
            </button>
          ))}
        </div>
        <label className="inline-select">
          <span className="visually-hidden">Kind</span>
          <select value={filter.kind} onChange={(e) => setFilter({ ...filter, kind: e.target.value as KindFilter })} aria-label="Kind">
            {KINDS.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
        </label>
        <input
          type="search"
          className="filter-q"
          value={filter.q}
          onChange={(e) => setFilter({ ...filter, q: e.target.value })}
          placeholder="Filter by name or description"
          aria-label="Filter by name or description"
        />
        <label className="choice">
          <input type="checkbox" checked={includeMissing} onChange={(e) => setIncludeMissing(e.target.checked)} />
          <span className="hint">Show missing items</span>
        </label>
      </div>
      {message && (
        <div role={message.error ? 'alert' : 'status'} className={message.error ? 'error' : 'hint'}>
          <p>{message.text}</p>
          {message.warnings && message.warnings.length > 0 && (
            <details className="more">
              <summary>{plural(message.warnings.length, 'scan warning')}</summary>
              <ul className="plain-list">
                {message.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      {items === null ? (
        <ul className="strips" aria-label="Loading the catalog">
          <li className="strip strip--skeleton" />
          <li className="strip strip--skeleton" />
        </ul>
      ) : items.length === 0 ? (
        <div className="empty">
          <p>The catalog is empty.</p>
          <p className="hint">ACC found no plugins and no MCP servers in the Claude config folder. Press Rescan after you install a plugin.</p>
        </div>
      ) : groups.length === 0 ? (
        <div className="empty">
          <p>No item matches the filter.</p>
          <p className="hint">Pick another review state or kind, or clear the text filter.</p>
        </div>
      ) : (
        <div className="catalog-groups" data-testid="catalog-list">
          {groups.map((g) =>
            g.plugin ? (
              <ul className="strips" key={g.plugin.id}>
                <ItemStrip
                  item={g.plugin}
                  childItems={g.children}
                  showChildren={open[g.plugin.key] ?? (filtering && g.children.length > 0)}
                  onToggleChildren={() => setOpen({ ...open, [g.plugin!.key]: !(open[g.plugin!.key] ?? (filtering && g.children.length > 0)) })}
                  busy={busy}
                  onReview={review}
                />
              </ul>
            ) : (
              <div key="loose" className="catalog-loose">
                {filter.kind === 'all' && <h3 className="subhead">MCP servers in Claude's config</h3>}
                <ul className="strips">
                  {g.children.map((c) => (
                    <ItemStrip key={c.id} item={c} childItems={[]} showChildren={false} busy={busy} onReview={review} />
                  ))}
                </ul>
              </div>
            ),
          )}
        </div>
      )}
    </section>
  );
}

// ---- Permission bundles (spec section 6.12, item 3) ----------------------------

interface EditorProps {
  bundle: PermissionBundle | null;
  onSaved: (b: PermissionBundle, created: boolean) => void;
  onCancel: () => void;
}

function RuleFindings({ check, list }: { check: RuleCheck | null; list: 'allow' | 'deny' }) {
  if (!check) return null;
  const problems = check.problems.filter((p) => p.list === list);
  const warnings = check.warnings.filter((p) => p.list === list);
  if (!problems.length && !warnings.length) return null;
  return (
    <ul className="rule-findings">
      {problems.map((p) => (
        <li key={`p-${p.rule}`} className="rule-finding rule-finding--problem">
          <span className="tag tag--danger">Problem</span>
          <span>
            <code className="code-inline">{p.rule}</code> {p.message}
          </span>
        </li>
      ))}
      {warnings.map((p) => (
        <li key={`w-${p.rule}`} className="rule-finding">
          <span className="tag tag--warn">Warning</span>
          <span>
            <code className="code-inline">{p.rule}</code> {p.message}
          </span>
        </li>
      ))}
    </ul>
  );
}

function BundleEditor({ bundle, onSaved, onCancel }: EditorProps) {
  const [name, setName] = useState(bundle?.name ?? '');
  const [description, setDescription] = useState(bundle?.description ?? '');
  const [allow, setAllow] = useState(rulesText(bundle?.allow ?? []));
  const [deny, setDeny] = useState(rulesText(bundle?.deny ?? []));
  const [check, setCheck] = useState<RuleCheck | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const id = useId();

  // Live validation: each pause in typing asks the server to check the rules.
  useEffect(() => {
    const mine = ++seq.current;
    setChecking(true);
    const t = setTimeout(() => {
      catalogApi.validate(parseRules(allow), parseRules(deny)).then(
        (r) => {
          if (mine !== seq.current) return;
          setCheck(r);
          setChecking(false);
        },
        (e: Error) => {
          if (mine !== seq.current) return;
          setChecking(false);
          setError(e.message);
        },
      );
    }, 300);
    return () => clearTimeout(t);
  }, [allow, deny]);

  const problems = check?.problems.length ?? 0;
  const save = () => {
    setBusy(true);
    setError(null);
    const draft = { name: name.trim(), description: description.trim() || null, allow: parseRules(allow), deny: parseRules(deny) };
    const p = bundle ? catalogApi.updateBundle(bundle.id, draft) : catalogApi.createBundle(draft);
    p.then(
      (b) => onSaved(b, !bundle),
      (e: HttpError) => {
        setError(e.message);
        const pr = e.body?.problems as RuleCheck['problems'] | undefined;
        if (pr) setCheck((c) => ({ problems: pr, warnings: c?.warnings ?? [], normalized: c?.normalized ?? { allow: [], deny: [] } }));
      },
    ).finally(() => setBusy(false));
  };

  const title = bundle ? `Edit the bundle ${bundle.name}` : 'New permission bundle';
  return (
    <form
      className="bundle-editor"
      aria-labelledby={`${id}-t`}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      data-testid="bundle-editor"
    >
      <h3 id={`${id}-t`}>{title}</h3>
      <div className="field">
        <label htmlFor={`${id}-name`}>Name</label>
        <input id={`${id}-name`} value={name} onChange={(e) => setName(e.target.value)} required maxLength={80} />
      </div>
      <div className="field">
        <label htmlFor={`${id}-desc`}>
          Description <span className="optional">optional</span>
        </label>
        <textarea id={`${id}-desc`} rows={2} value={description} onChange={(e) => setDescription(e.target.value)} />
      </div>
      <div className="field">
        <label htmlFor={`${id}-allow`}>Allow rules</label>
        <textarea
          id={`${id}-allow`}
          className="mono"
          rows={5}
          value={allow}
          onChange={(e) => setAllow(e.target.value)}
          spellCheck={false}
          aria-describedby={`${id}-rules-hint`}
        />
        <RuleFindings check={check} list="allow" />
      </div>
      <div className="field">
        <label htmlFor={`${id}-deny`}>Deny rules</label>
        <textarea
          id={`${id}-deny`}
          className="mono"
          rows={4}
          value={deny}
          onChange={(e) => setDeny(e.target.value)}
          spellCheck={false}
          aria-describedby={`${id}-rules-hint`}
        />
        <RuleFindings check={check} list="deny" />
      </div>
      <p className="hint" id={`${id}-rules-hint`}>
        Write one rule per line, such as <code className="code-inline">Bash(npm test:*)</code> or <code className="code-inline">Read(./src/**)</code>. A
        deny rule wins over an allow rule.
      </p>
      <p className={problems ? 'error' : 'hint'} aria-live="polite" data-testid="rule-check">
        {checking
          ? 'Checking the rules…'
          : check
            ? problems
              ? `${plural(problems, 'rule')} ${problems === 1 ? 'has a problem' : 'have problems'}. Fix ${problems === 1 ? 'it' : 'them'} before you save.`
              : `Every rule is well formed${check.warnings.length ? `, with ${plural(check.warnings.length, 'warning')}` : ''}.`
            : ''}
      </p>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="btn btn-primary" disabled={busy || checking || problems > 0 || !name.trim()}>
          {bundle ? `Save the bundle ${name.trim() || bundle.name}` : `Create the bundle ${name.trim()}`.trim()}
        </button>
        <button type="button" className="btn btn-quiet" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function BundleRow({
  bundle,
  onEdit,
  onDeleted,
}: {
  bundle: PermissionBundle;
  onEdit: () => void;
  onDeleted: (b: PermissionBundle) => void;
}) {
  const [showRules, setShowRules] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const del = () => {
    catalogApi.deleteBundle(bundle.id).then(
      () => onDeleted(bundle),
      (e: Error) => setError(e.message),
    );
  };
  return (
    <li className="bundle" data-testid="bundle-row">
      <div className="bundle-head">
        <span className="bundle-name">{bundle.name}</span>
        {bundle.builtIn && <span className="tag tag--accent">built in, read-only</span>}
        <span className="hint bundle-counts">
          {bundle.allow.length} allow, {bundle.deny.length} deny
        </span>
      </div>
      {bundle.description && <p className="bundle-desc">{bundle.description}</p>}
      <div className="actions">
        <button type="button" className="btn btn-sm btn-quiet" aria-expanded={showRules} onClick={() => setShowRules((s) => !s)}>
          {showRules ? 'Hide the rules' : 'Show the rules'}
        </button>
        {!bundle.builtIn && (
          <>
            <button type="button" className="btn btn-sm" onClick={onEdit} aria-label={`Edit ${bundle.name}`}>
              Edit
            </button>
            {!confirming && (
              <button type="button" className="btn btn-sm" onClick={() => setConfirming(true)} aria-label={`Delete ${bundle.name}`}>
                Delete
              </button>
            )}
          </>
        )}
      </div>
      {confirming && (
        <div className="decision" role="group" aria-label={`Delete ${bundle.name}`}>
          <p>Delete the bundle {bundle.name}? Projects that already use its rules keep them, because their settings files hold a copy.</p>
          <div className="actions">
            <button type="button" className="btn btn-danger btn-sm" onClick={del}>
              Delete the bundle {bundle.name}
            </button>
            <button type="button" className="btn btn-sm btn-quiet" onClick={() => setConfirming(false)}>
              Keep it
            </button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {showRules && (
        <div className="bundle-rules">
          <div>
            <h4 className="rules-title">Allow</h4>
            {bundle.allow.length ? <pre className="code-block">{rulesText(bundle.allow)}</pre> : <p className="hint">No allow rules.</p>}
          </div>
          <div>
            <h4 className="rules-title">Deny</h4>
            {bundle.deny.length ? <pre className="code-block">{rulesText(bundle.deny)}</pre> : <p className="hint">No deny rules.</p>}
          </div>
        </div>
      )}
    </li>
  );
}

function BundlesPanel() {
  const [bundles, setBundles] = useState<PermissionBundle[] | null>(null);
  const [editing, setEditing] = useState<number | 'new' | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const id = useId();

  const load = useCallback(() => {
    catalogApi.bundles().then(setBundles, (e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    load();
    return subscribeEvents((e) => {
      if (e.type === 'bundle.changed') load();
    });
  }, [load]);

  return (
    <section className="panel" aria-labelledby={`${id}-t`} data-testid="bundles-panel">
      <div className="panel-head">
        <h2 id={`${id}-t`}>Permission bundles</h2>
        {bundles && <span className="panel-sub">{plural(bundles.length, 'bundle')}</span>}
        <div className="panel-tools">
          {editing !== 'new' && (
            <button type="button" className="btn btn-sm" onClick={() => setEditing('new')}>
              New bundle
            </button>
          )}
        </div>
      </div>
      <p className="hint">A bundle is a named list of allow and deny rules. The new project form and project settings merge chosen bundles into the project's settings file.</p>
      {message && (
        <p role="status" className="hint">
          {message}
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {editing === 'new' && (
        <BundleEditor
          bundle={null}
          onCancel={() => setEditing(null)}
          onSaved={(b) => {
            setEditing(null);
            setMessage(`ACC created the bundle ${b.name}.`);
            load();
          }}
        />
      )}
      {bundles === null ? (
        <p className="muted">Loading the bundles…</p>
      ) : bundles.length === 0 ? (
        <p className="hint">No bundles yet. Press New bundle to make one.</p>
      ) : (
        <ul className="bundle-list">
          {bundles.map((b) =>
            editing === b.id ? (
              <li key={b.id} className="bundle">
                <BundleEditor
                  bundle={b}
                  onCancel={() => setEditing(null)}
                  onSaved={(nb) => {
                    setEditing(null);
                    setMessage(`ACC saved the bundle ${nb.name}.`);
                    load();
                  }}
                />
              </li>
            ) : (
              <BundleRow
                key={b.id}
                bundle={b}
                onEdit={() => setEditing(b.id)}
                onDeleted={(d) => {
                  setMessage(`ACC deleted the bundle ${d.name}.`);
                  load();
                }}
              />
            ),
          )}
        </ul>
      )}
    </section>
  );
}

export function CatalogPage() {
  return (
    <div className="page page-catalog">
      <header className="page-head">
        <div className="page-title">
          <h1>Catalog</h1>
        </div>
        <p className="page-desc">
          Review what new projects may use. ACC lists every plugin in the known marketplaces, the skills and agents inside each plugin, and the MCP
          servers in Claude's config.
        </p>
      </header>
      <div className="catalog-grid">
        <CatalogPanel />
        <BundlesPanel />
      </div>
    </div>
  );
}
