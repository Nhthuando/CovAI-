import { useEffect, useRef, useState } from 'react';
import {
  Activity, AlertTriangle, Check, CheckCircle2, ClipboardPaste, Cloud, Copy, CreditCard,
  Database, ExternalLink, Eye, EyeOff, FileWarning, KeyRound, Mail,
  Map as MapIcon, MessageSquare, Plug, Radio, Search, Settings2, Cpu,
} from 'lucide-react';
import { Button } from '../../ui/button.jsx';
import { Input } from '../../ui/input.jsx';
import { systemEvidenceRequest } from '../../../services/systemTest.service.js';
import { useToast } from '../ToastContext.jsx';
import ConfirmDialog from '../../common/ConfirmDialog.jsx';
import EnvImportDialog from './EnvImportDialog.jsx';

const icons = {
  payments: CreditCard,
  email: Mail,
  sms: MessageSquare,
  ai: Cpu,
  storage: Cloud,
  auth: KeyRound,
  maps: MapIcon,
  search: Search,
  realtime: Radio,
  monitoring: Activity,
  database: Database,
};

const statuses = {
  READY: ['Ready', CheckCircle2, 'bg-emerald-500/10 text-[var(--color-success)] border border-emerald-500/25'],
  NEEDS_CONFIG: ['Needs test key', AlertTriangle, 'bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border border-[var(--color-border)]'],
  HARDCODED: ['Key in source code', FileWarning, 'bg-rose-500/10 text-[var(--color-danger)] border border-rose-500/25'],
  OPTIONAL: ['Optional', null, 'border border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)]'],
};

const buttonMotion = 'transition-colors duration-150 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-[var(--color-focus)]/40';
const neutral = 'border border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)]';
const needsKey = service => ['NEEDS_CONFIG', 'HARDCODED'].includes(service.status);
const isReady = service => !needsKey(service) && (service.status === 'READY' ||
  (service.variables.length > 0 && service.variables.every(row => row.status === 'PRESENT')));
const serviceOrder = service => needsKey(service) ? 0 : isReady(service) ? 1 : 2;
const chip = 'rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-1.5 py-0.5 font-mono tabular-nums text-[11px] break-all';
const variableKey = row => `${row.envFile}:${row.name}`;
const featureLabel = feature => `${feature.method} ${feature.path}`;

const SENSITIVE_ENV_NAME_RE =
  /(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PEPPER|CREDENTIAL|PRIVATE|WEBHOOK|CERT|SIGNATURE|HASH|SALT|DSN)/i;
const EXPLICIT_SECRET_MARKER_RE =
  /(?:SECRET|PASSWORD|PASSWD|PEPPER|PRIVATE_KEY|API_KEY|ACCESS_KEY|CHECKSUM_KEY|SIGNING_KEY|WEBHOOK_SECRET)/i;
const NON_SENSITIVE_ENV_NAME_RE =
  /^(?:RUN_|ENABLE_|DISABLE_|SKIP_|NEXT_OUTPUT_|NEXT_PUBLIC_|VITE_|REACT_APP_|NUXT_PUBLIC_|PORT$|HOST$|HOSTNAME$|NODE_ENV$|LOG_LEVEL$|STORAGE_DRIVER$|SWAGGER_ENABLED$|COOKIE_SAME_SITE$|COOKIE_SECURE$|CHAT_PROVIDER$|PAYMENT_DEFAULT_PROVIDER$|RATE_LIMIT_|CHAT_RATE_LIMIT_|CHAT_TIMEOUT_)|(?:^|_)(?:TTL|DAYS|HOURS|MINUTES|SECONDS|MS|MAX|MIN|LIMIT|ENABLED|DISABLED|MODEL|PROVIDER|URL|URI|ORIGIN|HOST|HOSTNAME|PORT|LEVEL|DRIVER|MODE|PATH|DIR|BUCKET|BUCKET_NAME|REGION|ACCOUNT_ID|CLIENT_ID|SAME_SITE|SECURE|STANDALONE|COMMIT|SHA)$/i;

function isSensitiveEnvVariable(row, forceSecret = false) {
  const name = String(row?.name || '').trim();
  if (NON_SENSITIVE_ENV_NAME_RE.test(name) && !EXPLICIT_SECRET_MARKER_RE.test(name)) {
    return false;
  }
  return Boolean(forceSecret || row?.secret || SENSITIVE_ENV_NAME_RE.test(name));
}

function KeyField({ row, helper, value, rejected, disabled, canEdit, onChange, isSecret = true }) {
  const [visible, setVisible] = useState(false);
  const saved = row.status === 'PRESENT';
  const inMemory = row.storage === 'MEMORY';
  const placeholder = saved
    ? (inMemory
        ? `In memory · ${isSecret ? 'paste to replace' : 'enter value to replace'}`
        : `Set · ${isSecret ? 'paste to replace' : 'enter value to replace'}`)
    : (isSecret ? 'Paste test key' : 'Enter value');
  return <div className="space-y-1.5">
    <label className="block space-y-1.5">
      <span className="flex flex-wrap items-center justify-between gap-1 text-xs">
        <code className="break-all font-medium text-[var(--color-text)]" title={row.envFile}>{row.name}</code>
        {saved && <span className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 bg-emerald-500/10 text-[var(--color-success)] border border-emerald-500/25"><CheckCircle2 size={12} /> {inMemory ? 'In memory' : 'Saved'}</span>}
      </span>
      {canEdit && (
        <div className="relative flex items-center">
          <Input
            type={isSecret && !visible ? 'password' : 'text'}
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={event => onChange(row, event.target.value)}
            disabled={disabled}
            aria-invalid={rejected || undefined}
            placeholder={placeholder}
            className={`${isSecret ? 'pr-9' : ''} font-mono tabular-nums text-xs aria-invalid:border-rose-500`}
          />
          {isSecret && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className={buttonMotion + ' absolute right-1 top-1/2 -translate-y-1/2'}
              aria-label={`${visible ? 'Hide' : 'Show'} ${row.name}`}
              disabled={disabled}
              onClick={() => setVisible(!visible)}
            >
              {visible ? <EyeOff size={14} /> : <Eye size={14} />}
            </Button>
          )}
        </div>
      )}
    </label>
    {helper && <p className="text-xs text-[var(--color-text-muted)]">{helper}</p>}
    {rejected && <p role="alert" className="rounded-md px-2 py-1 text-xs bg-rose-500/10 text-[var(--color-danger)] border border-rose-500/25">This is a live key. Use a test-mode key.</p>}
  </div>;
}

function ServiceCard({ service, focused, renderField, canEdit, disabled }) {
  const card = useRef(null);
  const [copyStatus, setCopyStatus] = useState('');
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    if (!focused) return;
    const element = card.current;
    const frame = requestAnimationFrame(() => {
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      element.scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' });
      if (!reduceMotion) element.animate(
        [{ outline: '3px solid var(--color-primary)' }, { outline: '3px solid transparent' }],
        { duration: 1000 },
      );
    });
    return () => cancelAnimationFrame(frame);
  }, [focused]);

  const categoryIcon = service.inferred ? undefined : icons[service.category];
  const Icon = categoryIcon ?? (service.id === 'env:APP' ? Settings2 : Plug);
  const ready = isReady(service);
  const inMemory = service.variables.some(row => row.status === 'PRESENT' && row.storage === 'MEMORY');
  const [label, StatusIcon, tone] = ready ? statuses.READY : (statuses[service.status] ?? statuses.OPTIONAL);
  const features = service.features ?? [];
  const extra = features.slice(3).map(featureLabel);
  const envName = service.status === 'HARDCODED' ? service.hardcoded?.[0]?.envName : undefined;
  const snippet = envName ? `process.env.${envName}` : '';

  async function copySnippet() {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('failed');
    }
  }

  if (ready && !expanded) {
    return <article ref={card} className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2">
      <div className={'grid size-8 shrink-0 place-items-center rounded-md ' + neutral}><Icon size={16} /></div>
      <h4 className="min-w-0 break-words text-sm font-semibold">{service.label}</h4>
      <span className={'rounded-md px-2 py-0.5 text-[11px] font-medium ' + tone}>
        {inMemory ? 'Key in memory' : 'Key set'}
      </span>
      <span className="text-xs text-[var(--color-text-muted)]"><span className="font-mono tabular-nums">{features.length}</span> {features.length === 1 ? 'feature' : 'features'}</span>
      {canEdit && <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => setExpanded(true)} className={buttonMotion + ' ml-auto'}>Replace</Button>}
    </article>;
  }

  return <article ref={card} className="flex min-w-0 flex-col gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
    <header className="flex items-center gap-3">
      <div className={`grid size-8 shrink-0 place-items-center rounded-md ${neutral}`}><Icon size={16} /></div>
      <div className="min-w-0 space-y-1">
        <h4 className="break-words text-sm font-semibold">{service.label}</h4>
        <div className="flex flex-wrap gap-1.5">
          <span className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ${tone}`}>
            {StatusIcon && <StatusIcon size={12} />} {label}
          </span>
          {service.inferred && (
            <span className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium ${neutral}`}
              title="CovAI found these variables in your code. It doesn't know this provider, so check its docs for test keys.">
              <Search size={12} aria-hidden="true" /> Found in your code
            </span>
          )}
        </div>
      </div>
    </header>
    <div className="text-xs text-[var(--color-text-muted)]">
      {features.length ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span>Unlocks:</span>
          {features.slice(0, 3).map((feature, index) => <code key={index} className={chip}>{featureLabel(feature)}</code>)}
          {!!extra.length && <span tabIndex={0} className={`group relative cursor-help ${chip}`}>
            <span className="font-mono tabular-nums">{`+${extra.length}`}</span> more
            <span role="tooltip" className="pointer-events-none absolute left-0 top-full z-10 mt-1 hidden w-max max-w-52 space-y-1 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] p-2 shadow-sm group-hover:block group-focus:block">
              {extra.map((feature, index) => <span className="block" key={index}>{feature}</span>)}
            </span>
          </span>}
        </div>
      ) : <p>Used in app.js</p>}
    </div>
    {service.status === 'HARDCODED' && service.hardcoded?.map((entry, index) => (
      <p key={index} className="rounded-lg p-2.5 text-xs leading-relaxed bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border border-[var(--color-border)]">
        The key is written in <code className={chip}>{entry.sourceFile}:<span className="font-mono tabular-nums">{entry.line}</span></code>. Move it to <code className="break-all">process.env.{entry.envName}</code>, then add a test key.
      </p>
    ))}
    {snippet && <div className="flex items-center gap-2 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-2">
      <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap text-xs">{snippet}</code>
      <Button type="button" variant="ghost" size="icon-sm" className={buttonMotion + ' shrink-0'}
        aria-label={copyStatus === 'copied' ? 'Environment reference copied' : 'Copy environment reference'} onClick={copySnippet}>
        {copyStatus === 'copied' ? <Check /> : <Copy />}
      </Button>
      {copyStatus === 'failed' && <span role="status" className="rounded-md text-xs bg-rose-500/10 text-rose-400 border border-rose-500/20">Copy failed</span>}
    </div>}
    <div className="space-y-2">{service.variables.map(row => renderField(row, row.name === envName ? 'Saved for when the key is read from process.env.' : undefined))}</div>
    {(service.testKeyHint || service.testKeyUrl) && <footer className="mt-auto flex flex-wrap items-center justify-between gap-2 border-t border-[var(--color-border)] pt-2 text-xs">
      <span className="text-[var(--color-text-muted)]">{service.testKeyHint}</span>
      {service.testKeyUrl && <a href={service.testKeyUrl} target="_blank" rel="noopener noreferrer"
        className="inline-flex items-center gap-1 font-medium text-[var(--color-primary)] hover:underline">Get test keys <ExternalLink size={12} /></a>}
    </footer>}
  </article>;
}

export default function ExternalServicesPanel({
  snapshotId, revision, services, otherVariables, focusServiceId, canEdit,
  disabled, onSaved, secrets, onForget,
}) {
  const { showToast } = useToast();
  const [drafts, setDrafts] = useState({});
  const [rejected, setRejected] = useState([]);
  const [saving, setSaving] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [confirmForgetOpen, setConfirmForgetOpen] = useState(false);
  const [error, setError] = useState('');

  function update(row, value) {
    setDrafts(previous => ({ ...previous, [variableKey(row)]: { envFile: row.envFile, name: row.name, value } }));
    setRejected(previous => previous.filter(name => name !== row.name));
  }

  const variables = Object.values(drafts).filter(row => row.value.trim());
  const orderedServices = [...services].sort((left, right) => serviceOrder(left) - serviceOrder(right));
  const needed = services.filter(needsKey).length;
  const hasMemoryKey = [...services.flatMap(service => service.variables), ...otherVariables]
    .some(row => row.storage === 'MEMORY');
  const expiry = secrets?.expiresAt ? 'Keys expire ' + new Date(secrets.expiresAt).toLocaleString() : undefined;

  function forgetKeys() {
    setConfirmForgetOpen(true);
  }

  async function saveKeys() {
    setSaving(true);
    setError('');
    setRejected([]);
    try {
      await systemEvidenceRequest(snapshotId, 'setup/environment', {
        method: 'POST', data: { expectedWorkspaceRevision: revision, variables },
      });
      setDrafts({});
      showToast({ type: 'success', title: 'Keys saved for this session' });
      await onSaved();
    } catch (err) {
      const failure = err.response?.data;
      if (failure?.code === 'LIVE_CREDENTIAL_REJECTED' && failure.details?.variables?.length) {
        setRejected(failure.details.variables);
      } else {
        setError('Could not save test keys. Reload setup and try again.');
      }
    } finally {
      setSaving(false);
    }
  }

  const renderField = (row, helper, { forceSecret = false } = {}) =>
    row.status !== 'MANAGED' && (
      <KeyField
        key={variableKey(row)}
        row={row}
        helper={helper}
        isSecret={isSensitiveEnvVariable(row, forceSecret)}
        value={drafts[variableKey(row)]?.value ?? ''}
        rejected={rejected.includes(row.name)}
        disabled={disabled || saving}
        canEdit={canEdit}
        onChange={update}
      />
    );

  return <section className="space-y-3">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        <h3 className="text-sm font-semibold">Keys</h3>
        {!!needed && <span className={'rounded-md px-1.5 py-0.5 text-[11px] ' + neutral}>
          <span className="font-mono tabular-nums">{needed}</span> needed
        </span>}
      </div>
      {canEdit && <div className="ml-auto flex flex-wrap items-center gap-2">
        {hasMemoryKey && <Button className={buttonMotion} size="sm" variant="ghost" title={expiry} disabled={disabled || saving} onClick={forgetKeys}>Forget keys</Button>}
        <Button className={buttonMotion} size="sm" variant="secondary" disabled={disabled || saving} onClick={() => setImportOpen(true)}><ClipboardPaste /> Paste .env</Button>
      </div>}
    </header>
    {orderedServices.length ? <div className="space-y-2">
      {orderedServices.map(service => <ServiceCard key={service.id} service={service} focused={focusServiceId === service.id}
        canEdit={canEdit} disabled={disabled || saving} renderField={(row, helper) => renderField(row, helper, { forceSecret: service.id !== 'env:APP' })} />)}
    </div> : !otherVariables.length && <p className={'flex items-center gap-2 rounded-md px-3 py-2 text-xs ' + statuses.READY[2]}>
      <CheckCircle2 size={14} className="shrink-0" /> No keys needed. This app doesn't use external services.
    </p>}
    {!!otherVariables.length && <details open={otherVariables.some(row => row.status === 'MISSING' || (row.required && row.status !== 'PRESENT'))}
      className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-xs">
      <summary className="cursor-pointer font-medium">Other settings (<span className="font-mono tabular-nums">{otherVariables.length}</span>)</summary>
      <div className="mt-3 grid gap-3 md:grid-cols-2">{otherVariables.map(row => renderField(row))}</div>
    </details>}
    {error && <p role="alert" className="rounded-md px-2.5 py-1.5 text-xs bg-rose-500/10 text-[var(--color-danger)] border border-rose-500/25">{error}</p>}
    {canEdit && !!variables.length && <footer className="flex justify-end">
      <Button size="sm" className={buttonMotion} loading={saving} disabled={disabled || saving} onClick={saveKeys}>Save keys</Button>
    </footer>}
    {importOpen && <EnvImportDialog snapshotId={snapshotId} revision={revision} onClose={() => setImportOpen(false)} onImported={onSaved} />}
    <ConfirmDialog
      isOpen={confirmForgetOpen}
      onClose={() => setConfirmForgetOpen(false)}
      onConfirm={() => {
        setConfirmForgetOpen(false);
        onForget();
      }}
      title="Remove Test Keys from Memory"
      message="Remove all in-memory test keys for this session? Tests requiring external API credentials will pause until keys are re-entered."
      confirmText="Remove Keys"
      variant="danger"
    />
  </section>;
}
