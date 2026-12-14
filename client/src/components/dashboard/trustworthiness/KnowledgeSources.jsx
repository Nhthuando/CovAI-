import { useRef, useState } from 'react';
import { Check, Database, FileCode2, FileText, FolderGit2, Plus, Trash2, Upload } from 'lucide-react';
import { Button } from '../../ui/button';
import { Badge } from '../../ui/badge';
import { Panel, Field, EmptyState } from './ui';
import { buttonClass, inputClass } from './evaluationTheme';
import { getKnowledgeSourceStatusMeta } from './knowledgeSourceStatus';

const docKey = doc => `${doc.kind || 'FILE'}:${doc.path}`;
const docLabel = doc => (doc.kind === 'SEEDED_KNOWLEDGE' ? doc.name : doc.path);

export default function KnowledgeSources({ data, api, act, busy }) {
  const [name, setName] = useState('');
  const [content, setContent] = useState('');
  const [description, setDescription] = useState('');
  const snapshotId = data.designAudit?.snapshotId || '';
  const [filePath, setFilePath] = useState('');
  const [adding, setAdding] = useState(false);
  const docs = data.designAudit?.summary?.candidateDocs || [];
  const [method, setMethod] = useState(() => (docs.length > 0 ? 'project' : 'upload'));
  const inputRef = useRef(null);
  const [selectedFile, setSelectedFile] = useState(null);
  const imported = new Set(data.sources.map(source => source.name));
  // Only the suggested (and already chosen) files show by default; the rest are one click away.
  const [showAllDocs, setShowAllDocs] = useState(false);
  // Recommended documents start selected; `toggled` holds the user's changes, so a late audit still pre-selects.
  const [toggled, setToggled] = useState(() => new Set());
  const selectedDocs = new Set(docs.filter(doc => Boolean(doc.recommended) !== toggled.has(docKey(doc))).map(docKey));
  const shortList = docs.filter(doc => doc.recommended || selectedDocs.has(docKey(doc)) || imported.has(docLabel(doc)));
  const visibleDocs = showAllDocs || !shortList.length ? docs : shortList;
  const hiddenCount = docs.length - visibleDocs.length;

  const unimportedDocs = docs.filter(doc => !imported.has(docLabel(doc)));
  const unimportedSelected = docs.filter(doc => selectedDocs.has(docKey(doc)) && !imported.has(docLabel(doc)));
  const showRepoDiscoveryFirst = !adding && unimportedDocs.length > 0 && (!data.sources.length || unimportedDocs.some(doc => doc.recommended));

  const openPanel = (nextMethod = docs.length > 0 ? 'project' : 'upload') => {
    setMethod(nextMethod);
    setSelectedFile(null);
    setAdding(true);
  };

  const importSelectedProjectDocs = (extraPath = '') => {
    const chosen = docs.filter(doc => selectedDocs.has(docKey(doc)) && !imported.has(docLabel(doc)));
    const extra = extraPath.trim();
    if (!chosen.length && !extra) return;
    act(async () => {
      const results = [];
      for (const doc of chosen) {
        results.push(await api('/sources', 'POST', {
          name: docLabel(doc), snapshotId, filePath: doc.path,
          ...(doc.kind === 'SEEDED_KNOWLEDGE' ? { extract: 'SEEDED_KNOWLEDGE' } : {}),
        }));
      }
      if (extra) results.push(await api('/sources', 'POST', { name: extra, snapshotId, filePath: extra }));
      setFilePath('');
      setAdding(false);
      return results.at(-1);
    }, `${chosen.length + (extra ? 1 : 0)} document(s) imported.`);
  };

  const renderProjectFilesPicker = ({ showCustomPath = true } = {}) => (
    <div className="space-y-3">
      {!!docs.length && (
        <div className="space-y-2.5">
          <p className="text-sm text-[var(--color-text-secondary)]">
            {docs.some(doc => doc.recommended)
              ? 'Pre-selected from your source code: the files and database seeds your chatbot actually reads. Drafts and technical docs are excluded.'
              : 'Pick the project files your chatbot answers from.'}
          </p>
          <div className="flex flex-wrap gap-2">
            {visibleDocs.map(doc => {
              const key = docKey(doc);
              const done = imported.has(docLabel(doc));
              const checked = done || selectedDocs.has(key);
              const isSeed = doc.kind === 'SEEDED_KNOWLEDGE';
              return (
                <button key={key} type="button" aria-pressed={checked} disabled={busy || done}
                  title={doc.draft ? 'Marked as draft in the file' : doc.coveredBySeed ? 'Your chatbot reads the seeded copy instead' : undefined}
                  onClick={() => setToggled(previous => {
                    const next = new Set(previous);
                    if (next.has(key)) next.delete(key); else next.add(key);
                    return next;
                  })}
                  className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs transition-colors duration-150 disabled:cursor-default ${checked
                    ? 'border-[var(--color-primary)]/50 bg-[var(--color-primary)]/10 text-[var(--color-text)]'
                    : 'border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] hover:border-[var(--color-border-strong)]'}`}>
                  {checked
                    ? <Check aria-hidden="true" className="size-3.5 shrink-0 text-[var(--color-primary)]" />
                    : isSeed
                      ? <Database aria-hidden="true" className="size-3.5 shrink-0 text-[var(--color-text-muted)]" />
                      : <FileCode2 aria-hidden="true" className="size-3.5 shrink-0 text-[var(--color-text-muted)]" />}
                  <span className={isSeed ? 'font-medium' : 'font-mono'}>{docLabel(doc)}</span>
                  {!done && doc.usedByChatbot && !isSeed && <span className="text-[var(--color-text-muted)]">· Read by code</span>}
                  {done && <span className="text-[var(--color-text-muted)]">· Added</span>}
                  {!done && doc.draft && <span className="text-[var(--color-text-muted)]">· Draft</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {hiddenCount > 0 && (
        <button type="button" className="cursor-pointer text-xs font-medium text-[var(--color-text-secondary)] underline underline-offset-2 hover:text-[var(--color-text)]"
          onClick={() => setShowAllDocs(previous => !previous)}>
          {showAllDocs ? 'Show suggested only' : `Show all project files (${hiddenCount} more)`}
        </button>
      )}
      {showCustomPath && (
        <details>
          <summary className="cursor-pointer text-xs font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text)]">Import another path in repo</summary>
          <div className="mt-2">
            <Field label="Relative file path">
              <input className={`${inputClass} font-mono`} value={filePath} placeholder="docs/faq.md"
                onChange={event => setFilePath(event.target.value)} />
            </Field>
          </div>
        </details>
      )}
    </div>
  );

  return (
    <Panel>
      {!!data.sources.length && <ul className="divide-y divide-[var(--color-border)] overflow-hidden rounded-md border border-[var(--color-border)]">
        {data.sources.map(source => {
          const statusMeta = getKnowledgeSourceStatusMeta(source);
          const size = source.sizeBytes ?? source.size;
          const isProfile = source.provenance?.type === 'CHATBOT_PROFILE';
          const isSnapshot = source.provenance?.type === 'SNAPSHOT';
          const files = isProfile ? source.provenance.files || [] : [];
          return (
            <li key={source.id} className="flex flex-wrap items-center gap-3 px-4 py-3 transition-colors duration-150 hover:bg-[var(--color-surface-secondary)]/50">
              <FileText aria-hidden="true" className="size-4 shrink-0 text-[var(--color-text-muted)]" />
              <span className="min-w-0 flex-1">
                <span className="block break-words text-sm font-medium">{source.name}</span>
                {files.length > 0 && (
                  <span className="block break-words text-xs text-[var(--color-text-muted)]">
                    From {files.slice(0, 3).join(', ')}{files.length > 3 && ` +${files.length - 3}`}
                  </span>
                )}
                <span className="block font-mono text-xs tabular-nums text-[var(--color-text-muted)]">
                  v{source.version}{size != null ? ` · ${size < 1024 ? `${size} B` : `${(size / 1024).toFixed(1)} KB`}` : ''}
                </span>
              </span>
              {isSnapshot && <Badge variant="outline">From repo</Badge>}
              {isProfile && <Badge variant="outline">Profile</Badge>}
              <Badge variant={statusMeta.variant}>
                {statusMeta.isProcessing && <span aria-hidden="true" className="size-1.5 rounded-full bg-[var(--color-info)]" />}
                {statusMeta.label}
              </Badge>
              {!statusMeta.isProcessing && (
                <Button className={buttonClass} variant="ghost" size="sm" disabled={busy}
                  aria-label={`Remove ${source.name}`} title="Remove from future test questions"
                  onClick={() => act(() => api(`/sources/${source.id}`, 'DELETE'), 'Document removed. Create new test questions to use the change.')}>
                  <Trash2 aria-hidden="true" className="size-4" />
                </Button>
              )}
              {statusMeta.isFailed && statusMeta.errorMessage && (
                <p className="w-full break-words text-sm text-[var(--color-danger)]">{statusMeta.errorMessage}</p>
              )}
            </li>
          );
        })}
      </ul>}

      {showRepoDiscoveryFirst && (
        <section aria-label="Documents found in project source" className="space-y-4 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-secondary)]/35 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FolderGit2 className="size-4 text-[var(--color-primary)]" aria-hidden="true" />
              <h3 className="text-sm font-medium text-[var(--color-text)]">Detected in your project source</h3>
              <Badge variant="outline" className="font-mono tabular-nums">{unimportedDocs.length} available</Badge>
            </div>
          </div>
          {renderProjectFilesPicker({ showCustomPath: false })}
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <Button className={buttonClass} variant="primary" loading={busy}
              disabled={!unimportedSelected.length}
              onClick={() => importSelectedProjectDocs()}>
              Import selected ({unimportedSelected.length})
            </Button>
            <Button className={buttonClass} variant="secondary" disabled={busy} onClick={() => openPanel('upload')}>
              Add document
            </Button>
            {!data.sources.length && (
              <Button className={buttonClass} variant="ghost" disabled={busy} onClick={() => openPanel('profile')}>
                My chatbot has no documents
              </Button>
            )}
          </div>
        </section>
      )}

      {!data.sources.length && !adding && !showRepoDiscoveryFirst && (
        <EmptyState icon={FileText} title="Add your first document"
          description="No knowledge files were detected in your repository. Upload policies or FAQs manually, or test from your system prompt."
          action={
            <div className="flex flex-wrap justify-center gap-2">
              <Button className={buttonClass} variant="primary" disabled={busy} onClick={() => openPanel('upload')}>Add document</Button>
              <Button className={buttonClass} variant="secondary" disabled={busy} onClick={() => openPanel('profile')}>My chatbot has no documents</Button>
            </div>
          } />
      )}

      {!!data.sources.length && !adding && !showRepoDiscoveryFirst && (
        <Button className={buttonClass} variant="secondary" disabled={busy} onClick={() => openPanel()}><Plus aria-hidden="true" />Add document</Button>
      )}

      {adding && <div className="space-y-4 rounded-md border border-[var(--color-border)] p-4">
        <div role="group" aria-label="Add document method" className="flex flex-wrap gap-1 rounded-md border border-[var(--color-border)] p-1">
          {[
            ['project', 'From project files'], ['upload', 'Upload file'], ['paste', 'Paste text'],
            ['profile', 'No documents'],
          ].map(([value, label]) => (
            <Button key={value} className={buttonClass} variant={method === value ? 'secondary' : 'ghost'}
              aria-pressed={method === value} disabled={busy} onClick={() => setMethod(value)}>{label}</Button>
          ))}
        </div>
        {method === 'profile' && (
          <div className="space-y-3">
            <p className="text-sm text-[var(--color-text-muted)]">
              CovAI reads your system prompt and README, then tests the chatbot&apos;s role, safety and memory instead of document facts.
            </p>
            <form className="space-y-3" onSubmit={event => {
              event.preventDefault();
              act(async () => {
                const result = await api('/sources/from-project', 'POST', { description: description.trim() || undefined });
                setDescription('');
                setAdding(false);
                return result;
              }, 'Chatbot profile created.');
            }}>
              <Field label="What does your chatbot do? (optional)">
                <textarea className={inputClass} rows={4} maxLength={5000} value={description}
                  placeholder="e.g. Helps students plan their study week. Must not give medical advice."
                  onChange={event => setDescription(event.target.value)} />
              </Field>
              <Button className={buttonClass} type="submit" variant="primary" loading={busy}>Create profile</Button>
            </form>
          </div>
        )}
        {method === 'paste' && (
          <form className="space-y-3" onSubmit={event => {
            event.preventDefault();
            act(async () => {
              await api('/sources', 'POST', { name, content });
              setContent('');
              setName('');
              setAdding(false);
            }, 'Business document saved.');
          }}>
            <Field label="Document name">
              <input className={inputClass} required value={name} onChange={event => setName(event.target.value)} />
            </Field>
            <Field label="Content">
              <textarea className={inputClass} required rows={5} value={content}
                onChange={event => setContent(event.target.value)} />
            </Field>
            <Button className={buttonClass} type="submit" variant="primary" loading={busy}>Add document</Button>
          </form>
        )}
        {method === 'upload' && (
          <form className="space-y-3" onSubmit={event => {
            event.preventDefault();
            if (!selectedFile) return;
            const form = new FormData();
            form.append('file', selectedFile);
            act(async () => {
              const result = await api('/sources/upload', 'POST', form);
              setSelectedFile(null);
              setAdding(false);
              return result;
            }, 'Document queued for processing.');
          }}>
            <Field label="Upload a document" hint="PDF, DOCX, TXT, Markdown, JSON or YAML">
              <input ref={inputRef} className="sr-only" type="file" accept=".pdf,.docx,.txt,.md,.json,.yaml,.yml"
                disabled={busy} onChange={event => {
                  const file = event.target.files?.[0];
                  if (!file) return;
                  setSelectedFile(file);
                  event.target.value = '';
                }} />
              <button type="button" disabled={busy} onClick={() => inputRef.current?.click()}
                onDragOver={event => event.preventDefault()}
                onDrop={event => {
                  event.preventDefault();
                  const file = event.dataTransfer.files?.[0];
                  if (file) setSelectedFile(file);
                }}
                className="flex w-full cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed border-[var(--color-border-strong)] bg-[var(--color-surface-secondary)]/40 px-6 py-8 text-center transition-colors duration-150 outline-none hover:border-[var(--color-primary)]/50 hover:bg-[var(--color-primary)]/5 focus-visible:ring-2 focus-visible:ring-[var(--color-focus)]/50">
                <Upload className="size-5 text-[var(--color-text-muted)]" aria-hidden="true" />
                {selectedFile
                  ? <span className="break-all font-mono text-sm text-[var(--color-text)]">{selectedFile.name}</span>
                  : <span className="text-sm text-[var(--color-text-secondary)]"><span className="font-medium text-[var(--color-primary)]">Choose a file</span> or drop it here</span>}
              </button>
            </Field>
            <Button className={buttonClass} type="submit" variant="primary" loading={busy} disabled={!selectedFile}>Upload</Button>
          </form>
        )}
        {method === 'project' && (
          <form className="mt-3 space-y-3" onSubmit={event => {
            event.preventDefault();
            importSelectedProjectDocs(filePath);
          }}>
            {renderProjectFilesPicker({ showCustomPath: true })}
            <Button className={buttonClass} type="submit" variant="primary" loading={busy}
              disabled={!filePath.trim() && !unimportedSelected.length}>
              Import selected
            </Button>
          </form>
        )}
        <Button className={`${buttonClass} underline`} variant="ghost" disabled={busy} onClick={() => {
          setAdding(false);
          setSelectedFile(null);
        }}>Cancel</Button>
      </div>}
    </Panel>
  );
}
