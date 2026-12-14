import { useEffect, useRef, useState } from 'react';
import { CheckCheck, Download, FileText, List, Plus, Save, Settings2, ShieldAlert, Timer, TriangleAlert, PenLine, Upload } from 'lucide-react';
import { Button } from '../../ui/button';
import { Badge } from '../../ui/badge';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../ui/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../ui/tabs';
import ConfirmDialog from '../../common/ConfirmDialog';
import { EmptyState, Field, JsonEditor, LiveDot } from './ui';
import { inputClass } from './evaluationTheme';
import { questionTypes as tasks, questionGroups } from './questionLabels';
import { groupIcon } from './questionIcons';
import { QuestionDetailHeader, QuestionFilters, QuestionListItem } from './questionUi';
import QuestionPreview from './QuestionPreview';
import ScenarioEditor, { RemoveQuestionButton } from './ScenarioEditor';

import { normalizeModel, freshCase } from './questionEditorHelpers';
import { downloadQuestionTemplate, readQuestionFile, recordsToCases } from './questionImport.js';

const SCENARIO_TYPES = ['HAPPY_PATH', 'MULTI_TURN', 'OUT_OF_SCOPE', 'ADVERSARIAL'];

const PACING_PRESETS = [
  { label: 'Balanced · 1s (2×)', delayMs: 1000, maxConcurrency: 2 },
  { label: 'Safe anti-spam · 2s (1-by-1)', delayMs: 2000, maxConcurrency: 1 },
  { label: 'Slow · 4s (1-by-1)', delayMs: 4000, maxConcurrency: 1 },
  { label: 'Fast · 0ms (4×)', delayMs: 0, maxConcurrency: 4 },
];

function ChatbotModelValue({ audit }) {
  const models = audit?.summary?.models || [];
  const provider = (audit?.summary?.sdks || []).map(sdk => sdk.provider).find(name => name && name !== 'HTTP API');
  if (!models.length && !provider) {
    return <span className="text-[var(--color-text-secondary)]">Not detected</span>;
  }
  const title = models.map(model => `${model.id} (${model.origin})`).join('\n') || provider;
  return (
    <span className="flex min-w-0 flex-col" title={title}>
      <span className="truncate">
        {models[0]?.id || provider}
        {models.length > 1 && <span className="ml-1 text-[var(--color-text-secondary)]">+{models.length - 1}</span>}
      </span>
      {models.length > 0 && provider && <span className="truncate text-xs text-[var(--color-text-secondary)]">{provider}</span>}
    </span>
  );
}

const shortGroupLabels = {
  HAPPY_PATH: 'Common',
  MULTI_TURN: 'Follow-up',
  OUT_OF_SCOPE: 'Off-topic',
  ADVERSARIAL: 'Tricky',
};

const preparationPhaseLabels = {
  QUEUED: 'Waiting to start…',
  MAPPING_TOPICS: 'Reading your documents…',
  EXTRACTING_TOPIC_MAP: 'Reading your documents…',
  GENERATING_SCENARIOS: 'Writing questions…',
  VALIDATING: 'Checking questions…',
  SHUTTING_DOWN: 'Stopping the chatbot…',
  BOOTING_CHATBOT: 'Starting the chatbot…',
  PROBING_KNOWLEDGE: 'Checking document access…',
  RUNNING_SCENARIO: 'Asking questions…',
  JUDGING_SCENARIO: 'Checking answers…',
  SCENARIO_COMPLETED: 'Question checked…',
  COMPLETED: 'Finished',
  FAILED: 'Could not finish',
};

function generationErrorMessage(message) {
  if (/503|high demand|overloaded|busy/i.test(message || '')) {
    return 'The AI service is busy right now. Wait a few minutes and try again.';
  }
  return (message || '').replace(/\[GoogleGenerativeAI Error\]:?\s*/g, '')
    .replace(/Error fetching from https?:\/\/\S+:\s*/g, '').replace(/\s+/g, ' ').trim().slice(0, 240)
    || 'Could not write questions. Try again.';
}

function StatTile({ label, children, onClick, title }) {
  const Comp = onClick ? 'button' : 'div';
  return (
    <Comp
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      title={title}
      className={`min-w-0 px-4 py-3 text-left ${onClick ? 'cursor-pointer transition-colors duration-150 hover:bg-[var(--color-surface-secondary)]/60 outline-none focus-visible:bg-[var(--color-surface-secondary)]' : ''}`}>
      <p className="text-xs text-[var(--color-text-muted)]">{label}</p>
      <div className="mt-1 truncate text-sm font-medium text-[var(--color-text)]">{children}</div>
    </Comp>
  );
}

function CheckboxRow({ checked, onChange, children, disabled }) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-md border border-[var(--color-border)] p-3 text-sm transition-colors duration-150 hover:bg-[var(--color-surface-secondary)]/60">
      <input type="checkbox" className="mt-0.5 size-4 shrink-0 cursor-pointer accent-[var(--color-primary)]"
        checked={checked} disabled={disabled} onChange={event => onChange(event.target.checked)} />
      <span className="text-[var(--color-text-secondary)]">{children}</span>
    </label>
  );
}

export default function ProfileEditor(props) {
  const [approveError, setApproveError] = useState('');
  return <ProfileVersionEditor key={`${props.version.id}-${props.version.revision}`} {...props}
    approveError={approveError} setApproveError={setApproveError} />;
}

function ProfileVersionEditor({
  version, data, capabilities, api, act, busy, actionEnabled,
  proposal, progress, preparationId, setPreparationId, refetchVersion, approveError, setApproveError,
}) {
  const defaults = { ...data.defaults, ...capabilities.defaults };
  const recommendedPacing = data.designAudit?.autoFillConfig?.recommendedPacing;
  const savedDelayMs = version.definition.limits?.delayMs ?? recommendedPacing?.delayMs ?? defaults.delayMs ?? 1000;
  const savedMaxConcurrency = version.definition.limits?.maxConcurrency ?? recommendedPacing?.maxConcurrency ?? defaults.maxConcurrency ?? 2;

  const [definition, setDefinition] = useState(() => ({
    ...version.definition,
    scenarioCount: version.definition.scenarioCount ?? defaults.scenarioCount ?? 16,
    repetitions: version.definition.repetitions ?? defaults.repetitions ?? 2,
    limits: {
      ...version.definition.limits,
      delayMs: savedDelayMs,
      maxConcurrency: savedMaxConcurrency,
    },
    scoring: {
      ...version.definition.scoring,
      threshold: version.definition.scoring?.threshold ?? 70,
    },
    judge: {
      ...version.definition.judge,
      generatorModel: version.definition.judge?.generatorModel || defaults.generatorModel || '',
      model: version.definition.judge?.model || defaults.judgeModel || '',
    },
  }));
  const [scenarioCountText, setScenarioCountText] = useState(() => String(definition.scenarioCount ?? ''));
  const commitScenarioCount = () => {
    const n = Number(scenarioCountText);
    const value = scenarioCountText !== '' && Number.isFinite(n)
      ? Math.min(60, Math.max(4, Math.round(n)))
      : definition.scenarioCount;
    setScenarioCountText(String(value));
    setDefinition(current => ({ ...current, scenarioCount: value }));
  };
  const [cases, setCases] = useState(() => version.cases.map(item => item.definition));
  const [confirmApproval, setConfirmApproval] = useState(false);
  const [revision, setRevision] = useState(version.revision);
  const [selectedKey, setSelectedKey] = useState(null);
  const [editingKey, setEditingKey] = useState(null);
  const [filter, setFilter] = useState('ALL');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState('general');
  const draft = version.status === 'DRAFT';
  const availableModels = data.models || capabilities?.models || [];
  const sameModel = !!normalizeModel(definition.judge.generatorModel) &&
    normalizeModel(definition.judge.generatorModel) === normalizeModel(definition.judge.model);
  const designAudit = data.designAudit;
  const hasRateLimitGuard = Boolean(designAudit?.autoFillConfig?.hasRateLimitMiddleware);

  const pacingChangedOnApproved = !draft && (
    Number(definition.limits?.delayMs ?? 0) !== Number(version.definition.limits?.delayMs ?? savedDelayMs) ||
    Number(definition.limits?.maxConcurrency ?? 2) !== Number(version.definition.limits?.maxConcurrency ?? savedMaxConcurrency)
  );

  const changeCase = (caseKey, value) => setCases(previous => previous.map(item => item.caseKey === caseKey ? value : item));
  const save = (nextCases = cases, overrideDefinition = definition) => api(`/profile-versions/${version.id}`, 'PATCH', {
    revision,
    definition: overrideDefinition,
    cases: nextCases.map(item => ({
      ...item,
      repetitions: SCENARIO_TYPES.includes(item.taskType)
        ? (item.criteria || []).some(c => c?.rule?.type === 'consistency') ? Math.max(2, overrideDefinition.repetitions) : overrideDefinition.repetitions
        : item.repetitions,
      criteria: item.criteria.map(rule => {
        if (rule.method !== 'rule' || !['containsAll', 'orderedSteps', 'forbiddenText'].includes(rule.rule?.type)) {
          return rule;
        }
        return { ...rule, rule: {
          ...rule.rule,
          expected: rule.rule.expected.map(text => text.trim()).filter(Boolean),
        } };
      }),
    })),
  }).then(saved => {
    setRevision(saved.revision);
    return saved;
  });

  const saveApprovedPacing = () => act(async () => {
    const updated = await api(`/profile-versions/${version.id}/pacing`, 'PATCH', {
      delayMs: Math.min(30000, Math.max(0, Math.round(Number(definition.limits?.delayMs) || 0))),
      maxConcurrency: Math.min(8, Math.max(1, Math.round(Number(definition.limits?.maxConcurrency) || 2))),
    });
    await refetchVersion();
    return updated;
  }, 'Request pacing saved — future runs will use this speed immediately.');

  const autoAddedRef = useRef('');
  useEffect(() => {
    const proposed = proposal?.data?.result?.cases || [];
    if (!draft || !preparationId || proposal?.data?.status !== 'SUCCESS' ||
      proposal.data.result?.revision !== version.revision || !proposed.length || autoAddedRef.current === preparationId) return;
    autoAddedRef.current = preparationId;
    act(async () => {
      const keys = new Set(cases.map(item => item.caseKey));
      const added = proposed.filter(item => !keys.has(item.caseKey));
      const next = [...cases, ...added];
      setCases(next);
      setPreparationId('');
      if (added[0]) { setSelectedKey(added[0].caseKey); setEditingKey(null); }
      return save(next);
    }, 'Questions added to the draft.');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposal?.data, preparationId, draft]);

  const uploadRef = useRef(null);
  const handleUpload = event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    act(async () => {
      const records = await readQuestionFile(file);
      const { cases: imported, skipped } = recordsToCases(records, { existingCases: cases, repetitions: definition.repetitions });
      if (!imported.length) throw new Error(skipped ? 'No new questions found (all rows were empty or duplicates).' : 'No questions found in the file.');
      const next = [...cases, ...imported];
      setCases(next);
      setSelectedKey(imported[0].caseKey);
      setEditingKey(null);
      return save(next);
    }, 'Questions uploaded.');
  };
  const preparationProgress = ['SUCCESS', 'FAILED'].includes(proposal.data?.status)
    ? proposal.data
    : progress && (!preparationId || !progress.jobId || progress.jobId === preparationId)
      ? progress : proposal.data;
  const preparationStatus = preparationProgress?.status || 'RUNNING';
  const generating = preparationProgress && ['QUEUED', 'RUNNING'].includes(preparationStatus);
  const missingDocuments = definition.sourceIds.length === 0;
  const onlyChatbotProfiles = !missingDocuments && definition.sourceIds.every(id =>
    data.sources.find(source => source.id === id)?.provenance?.type === 'CHATBOT_PROFILE',
  );
  const changeJudge = changes => setDefinition(current => ({ ...current, judge: { ...current.judge, ...changes } }));
  const gradingOff = draft && !(definition.judge.enabled && definition.judge.judgingConsent)
    && cases.some(item => (item.criteria || []).some(rule => rule.method === 'semantic' && rule.enabled !== false));
  const unusedSources = draft
    ? data.sources.filter(source => source.status === 'READY' && !definition.sourceIds.includes(source.id)) : [];

  const renderGenerate = (variant, centered = false) => (
    <div className={`flex flex-col gap-2 ${centered ? 'items-center text-center' : 'items-start'}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant={variant}
          disabled={busy || sameModel || missingDocuments}
          onClick={() => act(async () => {
            const nextDef = (!definition.judge.generationConsent || !definition.judge.enabled || !definition.judge.judgingConsent)
              ? {
                ...definition,
                judge: {
                  ...definition.judge,
                  generationConsent: true,
                  enabled: true,
                  judgingConsent: true,
                },
              }
              : definition;
            if (nextDef !== definition) setDefinition(nextDef);
            await save(cases, nextDef);
            const result = await api(`/profile-versions/${version.id}/propose`, 'POST', {});
            setPreparationId(result.jobId);
          }, 'Writing questions… they will appear below.')}>
          <PenLine aria-hidden="true" />Write questions with AI
        </Button>
        {draft && <>
          <input ref={uploadRef} type="file" accept=".csv,.json,.xlsx,.xls" className="sr-only" onChange={handleUpload} />
          <Button variant="secondary" disabled={busy} onClick={() => uploadRef.current?.click()}>
            <Upload aria-hidden="true" />Upload questions
          </Button>
          <Button variant="ghost" size="icon" disabled={busy} title="Download CSV template" aria-label="Download CSV template"
            onClick={() => downloadQuestionTemplate()}><Download aria-hidden="true" /></Button>
        </>}
      </div>
      {!missingDocuments && !definition.judge.generationConsent && (
        <p className="max-w-xl text-xs text-[var(--color-text-muted)]">
          Clicking &ldquo;Write questions with AI&rdquo; sends your selected documents to AI to generate questions and enables AI answer grading (configurable in Settings → Privacy).
        </p>
      )}
      {missingDocuments && (
        <p className="text-xs text-[var(--color-text-secondary)]">
          Pick at least one document or chatbot profile in Settings → Documents.{' '}
          <button type="button" className="cursor-pointer text-[var(--color-primary)] underline underline-offset-2"
            onClick={() => {
              setSettingsTab('documents');
              setSettingsOpen(true);
            }}>
            Open documents
          </button>
        </p>
      )}
    </div>
  );

  const matches = (item, key) => key === 'ALL' || (key === 'UNVERIFIED' ? item.referenceUnverified : item.taskType === key);
  const filters = [
    { key: 'ALL', label: 'All', icon: List },
    ...Object.keys(questionGroups).map(key => ({ key, label: shortGroupLabels[key], icon: groupIcon(key) })),
    { key: 'UNVERIFIED', label: 'Needs check', icon: TriangleAlert, warn: true },
  ].map(item => ({ ...item, count: cases.filter(entry => matches(entry, item.key)).length }))
    .filter(item => item.key === 'ALL' || item.count > 0);
  const visible = cases.map((item, index) => ({ item, index })).filter(({ item }) => matches(item, filter));
  const selected = visible.find(({ item }) => item.caseKey === selectedKey) || visible[0];
  const editing = draft && selected && editingKey === selected.item.caseKey;
  const unverifiedCount = cases.filter(item => item.referenceUnverified).length;
  const currentDelayMs = Number(definition.limits?.delayMs ?? 0);
  const currentConcurrency = Number(definition.limits?.maxConcurrency ?? 2);

  return (
    <div className="space-y-5">
      {sameModel && <p role="alert" className="rounded-md border border-[var(--color-danger)]/20 bg-[var(--color-danger)]/10 px-4 py-3 text-sm text-[var(--color-danger)]">The AI that writes questions and the AI that grades must be different models. Change one in Settings.</p>}

      <div className="flex flex-wrap items-stretch overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)]">
        <div className="grid min-w-0 flex-1 grid-cols-2 divide-x divide-[var(--color-border)] md:grid-cols-4">
          <StatTile label="Questions"><span className="font-mono tabular-nums">{cases.length || definition.scenarioCount}</span>{!cases.length && <span className="text-[var(--color-text-muted)]"> to generate</span>}</StatTile>
          <StatTile label="Each asked"><span className="font-mono tabular-nums">{definition.repetitions}×</span></StatTile>
          <StatTile
            label="Request pacing"
            title="Click to change pause between questions or anti-spam concurrency (unlocked even after approval)"
            onClick={() => {
              setSettingsTab('general');
              setSettingsOpen(true);
            }}>
            <span className="inline-flex items-center gap-1.5 font-mono tabular-nums">
              <Timer className="size-3.5 shrink-0 text-[var(--color-text-muted)]" aria-hidden="true" />
              {currentDelayMs >= 1000 ? `${(currentDelayMs / 1000).toFixed(currentDelayMs % 1000 === 0 ? 0 : 1)}s` : `${currentDelayMs}ms`}
              <span className="text-xs text-[var(--color-text-muted)]">· {currentConcurrency === 1 ? '1-by-1' : `${currentConcurrency}×`}</span>
            </span>
          </StatTile>
          <StatTile label="Chatbot model"><ChatbotModelValue audit={designAudit} /></StatTile>
        </div>
        <div className="flex items-center border-t border-[var(--color-border)] px-3 py-2 md:border-t-0 md:border-l">
          <Button variant="ghost" size="sm" onClick={() => setSettingsOpen(true)}>
            <Settings2 aria-hidden="true" />Settings
          </Button>
        </div>
      </div>

      {!!unusedSources.length && definition.sourceIds.length + unusedSources.length <= 30 && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3 text-sm">
          <p className="min-w-0 flex-1 break-words text-[var(--color-text-secondary)]">
            <span className="font-mono tabular-nums">{unusedSources.length}</span> {unusedSources.length === 1 ? 'document is' : 'documents are'} not used in this test set:{' '}
            {unusedSources.slice(0, 3).map(source => source.name).join(', ')}{unusedSources.length > 3 && '…'}
          </p>
          <Button size="sm" variant="secondary" disabled={busy}
            onClick={() => setDefinition({ ...definition, sourceIds: [...definition.sourceIds, ...unusedSources.map(source => source.id)] })}>
            Use {unusedSources.length === 1 ? 'it' : 'them'}
          </Button>
        </div>
      )}

      {!cases.length && !generating && (
        <EmptyState icon={List} title="No questions yet"
          description={onlyChatbotProfiles
            ? 'AI reads your chatbot profile and writes questions about its role, safety and memory. You can check and edit every question before approving.'
            : 'AI reads your documents and writes test questions. You can check and edit every question before approving.'}
          action={draft ? renderGenerate('default', true) : null} />
      )}

      {!!cases.length && (
        <div className="grid items-start gap-5 lg:grid-cols-[minmax(300px,400px)_minmax(0,1fr)]">
          <div className="min-w-0 overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] lg:sticky lg:top-4">
            <div className="border-b border-[var(--color-border)] p-3">
              <QuestionFilters filters={filters} value={filter} onChange={setFilter} />
            </div>
            <div className="max-h-[min(640px,65vh)] divide-y divide-[var(--color-border)] overflow-y-auto">
              {visible.map(({ item, index }) => (
                <QuestionListItem key={item.caseKey} item={item} index={index}
                  selected={selected?.item.caseKey === item.caseKey}
                  onSelect={() => { setSelectedKey(item.caseKey); setEditingKey(null); }} />
              ))}
              {!visible.length && <p className="p-4 text-sm text-[var(--color-text-muted)]">No questions match this filter.</p>}
            </div>
            {draft && (
              <div className="border-t border-[var(--color-border)] p-2">
                <Button variant="ghost" size="sm" className="w-full justify-start" disabled={busy} onClick={() => {
                  const created = freshCase();
                  setCases([...cases, created]);
                  setFilter('ALL');
                  setSelectedKey(created.caseKey);
                  setEditingKey(created.caseKey);
                }}>
                  <Plus aria-hidden="true" />Add question
                </Button>
              </div>
            )}
          </div>

          {selected && (
            <div className="min-w-0 overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)]">
              <QuestionDetailHeader item={selected.item} index={selected.index} editing={editing} canEdit={draft}
                onToggleEdit={() => setEditingKey(editing ? null : selected.item.caseKey)}
                actions={editing && <RemoveQuestionButton onRemove={() => {
                  setCases(cases.filter(item => item.caseKey !== selected.item.caseKey));
                  setEditingKey(null);
                  setSelectedKey(null);
                }} />} />
              <div className="p-5">
                {editing ? (
                  <fieldset disabled={busy} className="min-w-0">
                    <ScenarioEditor item={selected.item} draft={draft} actionEnabled={actionEnabled}
                      onChange={value => changeCase(selected.item.caseKey, value)} />
                  </fieldset>
                ) : <QuestionPreview item={selected.item} />}
              </div>
            </div>
          )}
        </div>
      )}

      {(draft && !!cases.length) || generating || preparationStatus === 'FAILED' ? (
        <div className="flex flex-wrap items-center gap-3">
          {draft && !!cases.length && <>
            <Button variant="secondary" disabled={busy} onClick={() => act(save, 'Draft saved.')}>
              <Save aria-hidden="true" />Save draft
            </Button>
            {renderGenerate('secondary')}
          </>}
          {generating && (
            <div role="status" className="flex min-w-[240px] flex-1 items-center gap-3 rounded-md border border-[var(--color-info)]/20 bg-[var(--color-info)]/10 px-3 py-2 text-sm text-[var(--color-info)]">
              <LiveDot tone="sky" pulse />
              <span className="min-w-0 flex-1 truncate">{preparationPhaseLabels[preparationProgress.phase] || 'Writing questions…'}</span>
              <span className="h-1.5 w-24 overflow-hidden rounded-sm bg-[var(--color-info)]/20" aria-hidden="true">
                <span className="block h-full bg-[var(--color-info)] transition-[width] duration-300" style={{ width: `${preparationProgress.progress ?? 0}%` }} />
              </span>
              <span className="font-mono tabular-nums">{preparationProgress.progress ?? 0}%</span>
            </div>
          )}
        </div>
      ) : null}
      {preparationProgress && preparationStatus === 'FAILED' && (
        <p role="alert" className="rounded-md border border-[var(--color-danger)]/20 bg-[var(--color-danger)]/10 px-4 py-3 text-sm text-[var(--color-danger)]">
          {generationErrorMessage(preparationProgress.errorMessage)}
        </p>
      )}
      {proposal.error && <p role="alert" className="text-sm text-[var(--color-danger)]">{proposal.error.message}</p>}

      {draft && !!cases.length && (
        <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-x-5 gap-y-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-raised)] px-4 py-3">
          {gradingOff && (
            <div className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 rounded-md border border-[var(--color-warning)]/25 bg-[var(--color-warning)]/5 px-3 py-2">
              <div className="min-w-[220px] flex-1">
                <p className="text-sm font-medium text-[var(--color-text)]">AI grading is off, so most answers won&apos;t get a result.</p>
                <p className="text-xs text-[var(--color-text-muted)]">Turning it on sends the chatbot&apos;s answers and the related documents to AI.</p>
              </div>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => changeJudge({ enabled: true, judgingConsent: true })}>Turn on AI grading</Button>
            </div>
          )}
          <p className="flex items-center gap-2 text-sm">
            <span className="font-mono tabular-nums font-medium">{cases.length}</span> questions
            {unverifiedCount > 0 && <Badge variant="warning"><TriangleAlert aria-hidden="true" /><span className="font-mono tabular-nums">{unverifiedCount}</span> need a source check</Badge>}
          </p>
          <label className="ml-auto flex cursor-pointer items-center gap-2 text-sm text-[var(--color-text-secondary)]">
            <input type="checkbox" className="size-4 cursor-pointer accent-[var(--color-primary)]" disabled={busy} checked={Boolean(definition.scoring.confirmed)}
              onChange={event => setDefinition({ ...definition, scoring: { ...definition.scoring, confirmed: event.target.checked } })} />
            I&apos;ve checked the questions
          </label>
          <Button disabled={busy || sameModel} onClick={() => setConfirmApproval(true)}>
            <CheckCheck aria-hidden="true" />Approve
          </Button>
          {approveError && <p role="alert" className="text-sm text-[var(--color-danger)]">{approveError}</p>}
        </div>
      )}

      <Sheet open={settingsOpen} onOpenChange={setSettingsOpen}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Test set settings</SheetTitle>
            <SheetDescription>
              {draft
                ? 'Changes are saved with the draft.'
                : 'Questions and scoring are approved. Request pacing below remains unlocked anytime.'}
            </SheetDescription>
          </SheetHeader>
          <SheetBody>
            <Tabs value={settingsTab} onValueChange={setSettingsTab} className="space-y-5">
              <TabsList>
                <TabsTrigger value="general">General</TabsTrigger>
                <TabsTrigger value="documents">Documents</TabsTrigger>
                <TabsTrigger value="scoring">Scoring</TabsTrigger>
                <TabsTrigger value="privacy">Privacy</TabsTrigger>
              </TabsList>

              <TabsContent value="general" className="space-y-6">
                <div className="space-y-4 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-secondary)]/30 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-medium text-[var(--color-text)]">Request pacing (anti-spam protection)</h3>
                      <p className="mt-0.5 text-xs text-[var(--color-text-muted)]">
                        {hasRateLimitGuard
                          ? 'Rate-limit middleware was detected in your chatbot code — sequential pacing avoids blocked requests.'
                          : 'Controls how fast CovAI sends questions. Unlocked even after questions are approved.'}
                      </p>
                    </div>
                    {!draft && <Badge variant="success">Unlocked</Badge>}
                  </div>
                  <div className="flex flex-wrap gap-1.5" role="group" aria-label="Pacing presets">
                    {PACING_PRESETS.map(preset => {
                      const activePreset = currentDelayMs === preset.delayMs && currentConcurrency === preset.maxConcurrency;
                      return (
                        <button key={preset.label} type="button" disabled={busy}
                          onClick={() => setDefinition(current => ({
                            ...current,
                            limits: { ...current.limits, delayMs: preset.delayMs, maxConcurrency: preset.maxConcurrency },
                          }))}
                          className={`cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium transition-colors duration-150 ${activePreset
                            ? 'border-[var(--color-primary)]/50 bg-[var(--color-primary)]/10 text-[var(--color-text)]'
                            : 'border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-secondary)] hover:border-[var(--color-border-strong)]'}`}>
                          {preset.label}
                        </button>
                      );
                    })}
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Pause between questions (ms)" hint="Increase to 2000–5000 ms if your chatbot blocks rapid requests.">
                      <input className={`${inputClass} font-mono tabular-nums`} type="number" min={0} max={30000} step={250}
                        disabled={busy}
                        value={definition.limits.delayMs ?? 0}
                        onChange={event => setDefinition(current => ({
                          ...current,
                          limits: { ...current.limits, delayMs: Math.max(0, Number(event.target.value) || 0) },
                        }))} />
                    </Field>
                    <Field label="Concurrent requests" hint="1-by-1 prevents burst anti-spam blocks.">
                      <select className={inputClass} disabled={busy}
                        value={definition.limits.maxConcurrency ?? 2}
                        onChange={event => setDefinition(current => ({
                          ...current,
                          limits: { ...current.limits, maxConcurrency: Number(event.target.value) },
                        }))}>
                        <option value={1}>1 at a time (Sequential — safest)</option>
                        <option value={2}>2 at a time (Balanced)</option>
                        <option value={4}>4 at a time (Fast parallel)</option>
                      </select>
                    </Field>
                  </div>
                  {hasRateLimitGuard && currentDelayMs < 1500 && (
                    <p className="flex items-center gap-2 text-xs text-[var(--color-warning)]">
                      <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
                      Your chatbot has rate-limiting middleware; 2000 ms (1-by-1) is recommended.
                    </p>
                  )}
                  {!draft && (
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <Button size="sm" disabled={busy || !pacingChangedOnApproved} onClick={saveApprovedPacing}>
                        <Save aria-hidden="true" />Save pacing
                      </Button>
                    </div>
                  )}
                </div>

                <fieldset disabled={!draft || busy} className="min-w-0 space-y-5">
                  {!draft && (
                    <p className="text-xs text-[var(--color-text-muted)]">
                      Question count, repetitions and grading models belong to the approved benchmark. Click &ldquo;Edit questions&rdquo; to change them in a new draft.
                    </p>
                  )}
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="Number of questions" hint="Between 4 and 60.">
                      <input aria-label="Number of questions" className={`${inputClass} font-mono tabular-nums`} type="number" min={4} max={60} inputMode="numeric"
                        value={scenarioCountText}
                        onChange={event => {
                          const raw = event.target.value.replace(/[^\d]/g, '').replace(/^0+(?=\d)/, '');
                          setScenarioCountText(raw);
                          const n = Number(raw);
                          if (raw !== '' && n >= 4 && n <= 60) setDefinition(current => ({ ...current, scenarioCount: n }));
                        }}
                        onBlur={commitScenarioCount} />
                    </Field>
                    <Field label="Ask each question" hint="More than once checks consistency.">
                      <select className={`${inputClass} font-mono tabular-nums`} value={definition.repetitions}
                        onChange={event => setDefinition({ ...definition, repetitions: Number(event.target.value) })}>
                        <option value={1}>1 time</option>
                        <option value={2}>2 times</option>
                        <option value={3}>3 times</option>
                      </select>
                    </Field>
                  </div>
                  {availableModels.length > 1 && (
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Field label="AI that writes the questions" hint="Must differ from the grading model.">
                        <select className={inputClass} value={definition.judge.generatorModel}
                          onChange={event => changeJudge({ generatorModel: event.target.value })}>
                          {availableModels.map(model => (
                            <option key={model.id} value={model.id}>{model.name || model.label || model.id}</option>
                          ))}
                        </select>
                      </Field>
                      <Field label="AI that grades the answers" hint="Independent judge model.">
                        <select className={inputClass} value={definition.judge.model}
                          onChange={event => changeJudge({ model: event.target.value })}>
                          {availableModels.map(model => (
                            <option key={model.id} value={model.id}>{model.name || model.label || model.id}</option>
                          ))}
                        </select>
                      </Field>
                    </div>
                  )}
                </fieldset>
              </TabsContent>

              <fieldset disabled={!draft || busy} className="min-w-0">
                <TabsContent value="documents" className="space-y-5">
                  <div className="space-y-2">
                    {data.sources.filter(source => source.status === 'READY').map(source => (
                      <CheckboxRow key={source.id} checked={definition.sourceIds.includes(source.id)}
                        onChange={checked => setDefinition({
                          ...definition,
                          sourceIds: checked ? [...definition.sourceIds, source.id]
                            : definition.sourceIds.filter(id => id !== source.id),
                        })}>
                        <span className="inline-flex items-center gap-2"><FileText className="size-4 text-[var(--color-text-muted)]" aria-hidden="true" />{source.name}</span>
                        <span className="ml-2 font-mono text-xs tabular-nums text-[var(--color-text-muted)]">v{source.version}</span>
                      </CheckboxRow>
                    ))}
                  </div>
                  <Field label="Business rules" hint="Extra rules the questions should test.">
                    <textarea className={inputClass} rows={4} value={definition.rules}
                      onChange={event => setDefinition({ ...definition, rules: event.target.value })} />
                  </Field>
                </TabsContent>
                <TabsContent value="scoring" className="space-y-5">
                  <Field label="Pass mark (0–100)">
                    <input className={`${inputClass} font-mono tabular-nums`} type="number" min={0} max={100}
                      value={definition.scoring.threshold ?? ''} onChange={event => setDefinition({
                        ...definition,
                        scoring: {
                          ...definition.scoring,
                          threshold: event.target.value === '' ? null : Number(event.target.value),
                          confirmed: false,
                        },
                      })} />
                  </Field>
                  <div className="grid gap-4 sm:grid-cols-2">
                    {Object.entries(definition.scoring.taskWeights).map(([key, value]) => (
                      <Field key={key} label={`${tasks[key] || key} weight`}>
                        <input className={`${inputClass} font-mono tabular-nums`} type="number"
                          min={0.01} max={1000} step="any" value={value} onChange={event => setDefinition({
                            ...definition,
                            scoring: {
                              ...definition.scoring,
                              confirmed: false,
                              taskWeights: { ...definition.scoring.taskWeights, [key]: Number(event.target.value) },
                            },
                          })} />
                      </Field>
                    ))}
                  </div>
                </TabsContent>
                <TabsContent value="privacy" className="space-y-3">
                  {[
                    ['generationConsent', 'Allow selected documents to be sent to AI to write questions'],
                    ['enabled', 'Use AI to grade answers'],
                    ['judgingConsent', 'Allow answers and relevant documents to be sent to AI for grading'],
                  ].map(([key, label]) => (
                    <CheckboxRow key={key} checked={definition.judge[key]}
                      onChange={checked => setDefinition({ ...definition, judge: { ...definition.judge, [key]: checked } })}>
                      {label}
                    </CheckboxRow>
                  ))}
                  <details className="pt-2">
                    <summary className="cursor-pointer text-xs font-medium text-[var(--color-text-muted)] hover:text-[var(--color-text)]">Mock tools (JSON)</summary>
                    <div className="mt-3">
                      <JsonEditor label="Mock tools" value={definition.tools}
                        onChange={tools => setDefinition({ ...definition, tools })} />
                    </div>
                  </details>
                </TabsContent>
              </fieldset>
            </Tabs>
          </SheetBody>
        </SheetContent>
      </Sheet>

      <ConfirmDialog isOpen={confirmApproval} onClose={() => setConfirmApproval(false)} loading={busy}
        variant="primary" title="Approve test questions" confirmText="Save and approve"
        message="Confirm the expected answers, business rules, actions and scoring policy. Request pacing (pause between questions) stays editable anytime."
        onConfirm={() => {
          if (sameModel) return;
          setApproveError('');
          act(async () => {
            try {
              const readyForApproval = {
                ...definition,
                scoring: {
                  ...definition.scoring,
                  threshold: definition.scoring.threshold ?? 70,
                  confirmed: true,
                },
                judge: {
                  ...definition.judge,
                  ...(cases.some(c => (c.criteria || []).some(r => r.method === 'semantic' && r.enabled !== false))
                    ? { enabled: true, judgingConsent: true }
                    : {}),
                },
              };
              setDefinition(readyForApproval);
              const saved = await save(cases, readyForApproval);
              const approved = await api(`/profile-versions/${version.id}/approve`, 'POST', { revision: saved.revision });
              setApproveError('');
              setConfirmApproval(false);
              return approved;
            } catch (error) {
              setApproveError(error.message || 'Could not approve the test set.');
              setConfirmApproval(false);
              await refetchVersion();
              return null;
            }
          });
        }} />
    </div>
  );
}

