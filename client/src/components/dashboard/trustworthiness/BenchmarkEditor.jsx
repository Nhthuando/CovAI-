import { useState } from 'react';
import { FolderPlus, ListChecks, Pencil, PenLine } from 'lucide-react';
import { Button } from '../../ui/button';
import { Badge } from '../../ui/badge';
import { Skeleton } from '../../common/Skeleton';
import { useTrustworthinessQuery } from '../../../hooks/useTrustworthinessQuery';
import { Field, EmptyState } from './ui';
import { inputClass } from './evaluationTheme';
import ProfileEditor from './ProfileEditor';

export default function BenchmarkEditor({
  projectId, data, capabilities, api, act, busy, selectedVersion, navigateView, prepareByVersion, actionEnabled,
}) {
  const [name, setName] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [preparation, setPreparation] = useState({ versionId: '', id: '' });
  const profiles = data.profiles.filter(profile => !profile.archivedAt);
  const defaultProfile = profiles[0] || null;
  const versionId = selectedVersion || defaultProfile?.versions?.[0]?.id;
  const version = useTrustworthinessQuery(projectId, `/profile-versions/${versionId}`, { enabled: !!versionId });
  const preparationId = preparation.versionId === versionId ? preparation.id : (version.data?.latestPreparation?.id || '');
  const proposal = useTrustworthinessQuery(projectId, `/preparations/${preparationId}`, {
    enabled: !!preparationId,
    poll: true,
    stopWhenDone: true,
  });
  const selectedProfile = profiles.find(profile => profile.versions.some(item => item.id === versionId)) || defaultProfile;
  const approvedInSelected = selectedProfile?.versions?.find(item => item.status === 'APPROVED') || null;
  const draftInSelected = selectedProfile?.versions?.find(item => item.status === 'DRAFT') || null;
  const viewingDraftOverApproved = Boolean(
    version.data?.status === 'DRAFT' && approvedInSelected && approvedInSelected.id !== version.data.id,
  );
  const hasReadySources = (data.sources || []).some(source => source.status === 'READY');

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          {profiles.length > 1 ? (
            <select aria-label="Test set" className={`${inputClass} w-auto font-medium`} value={selectedProfile?.id || ''}
              onChange={event => {
                const chosen = profiles.find(item => item.id === event.target.value);
                if (chosen?.versions?.[0]?.id) {
                  navigateView('questions', { profileVersionId: chosen.versions[0].id });
                }
              }}>
              {profiles.map(profile => {
                const latest = profile.versions?.[0];
                return (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}{latest?.status === 'DRAFT' ? ' (Editing draft)' : ''}
                  </option>
                );
              })}
            </select>
          ) : (
            <span className="font-medium text-[var(--color-text)]">{selectedProfile?.name || 'Test set'}</span>
          )}
          {version.data && (
            <Badge variant={version.data.status === 'APPROVED' ? 'success' : 'warning'}>
              {version.data.status === 'APPROVED' ? 'Approved' : 'Draft'}
            </Badge>
          )}
          {viewingDraftOverApproved && (
            <button type="button"
              onClick={() => navigateView('questions', { profileVersionId: approvedInSelected.id })}
              className="cursor-pointer text-xs text-[var(--color-text-muted)] underline underline-offset-2 hover:text-[var(--color-text)]">
              View active approved set
            </button>
          )}
          {version.data?.status === 'APPROVED' && draftInSelected && draftInSelected.id !== version.data.id && (
            <button type="button"
              onClick={() => navigateView('questions', { profileVersionId: draftInSelected.id })}
              className="cursor-pointer text-xs text-[var(--color-primary)] underline underline-offset-2 hover:opacity-90">
              Resume editing draft
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {version.data?.status === 'APPROVED' && !draftInSelected && (
            <Button variant="secondary" size="sm" disabled={busy}
              onClick={() => act(async () => {
                const next = await api(`/profiles/${version.data.profileId}/versions`, 'POST', {});
                navigateView('questions', { profileVersionId: next.id });
              })}>
              <Pencil aria-hidden="true" />Edit questions
            </Button>
          )}
          <Button variant="ghost" size="sm" aria-expanded={showCreate}
            onClick={() => setShowCreate(!showCreate)}>
            <FolderPlus aria-hidden="true" />New test set
          </Button>
        </div>
      </div>

      {viewingDraftOverApproved && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--color-warning)]/25 bg-[var(--color-warning)]/5 px-4 py-2.5 text-xs text-[var(--color-text-secondary)]">
          <span>
            You are editing a draft. Approve it below when ready — until then, evaluation runs use your previously approved questions.
          </span>
        </div>
      )}

      {showCreate && (
        <form className="flex flex-wrap items-end gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4" onSubmit={event => {
          event.preventDefault();
          act(async () => {
            const profile = await api('/profiles', 'POST', { name });
            setName('');
            setShowCreate(false);
            navigateView('questions', { profileVersionId: profile.versions[0].id });
          });
        }}>
          <div className="min-w-[240px] flex-1">
            <Field label="Name">
              <input className={inputClass} required autoFocus value={name} placeholder="Shop policy questions"
                onChange={event => setName(event.target.value)} />
            </Field>
          </div>
          <Button type="submit" disabled={busy}>Create</Button>
          <Button variant="ghost" onClick={() => setShowCreate(false)}>Cancel</Button>
        </form>
      )}
      {version.error && <p role="alert" className="text-sm text-[var(--color-danger)]">{version.error.message}</p>}
      {version.isFetching && !version.data && versionId && (
        <div role="status" aria-label="Loading test set" className="space-y-4">
          <Skeleton rounded="rounded-lg" className="h-16 w-full" />
          <Skeleton rounded="rounded-lg" className="h-96 w-full" />
        </div>
      )}
      {!versionId && (
        <EmptyState icon={ListChecks} title="Ready to create test questions"
          description={hasReadySources
            ? 'CovAI can create a default test set and write 16 questions from your documents in one click.'
            : 'Create a default test set now, or add business documents in Step 2 first.'}
          action={
            <div className="flex flex-wrap justify-center gap-2">
              <Button disabled={busy} onClick={() => act(async () => {
                const res = await api('/quick-setup', 'POST', { generateQuestions: hasReadySources });
                if (res?.profileVersionId) {
                  if (res.preparationJobId) {
                    setPreparation({ versionId: res.profileVersionId, id: res.preparationJobId });
                  }
                  navigateView('questions', { profileVersionId: res.profileVersionId });
                }
                return res;
              }, hasReadySources ? 'Writing questions… they will appear below.' : 'Test set created.')}>
                <PenLine aria-hidden="true" />
                {hasReadySources ? 'Write questions with AI' : 'Create default test set'}
              </Button>
              <Button variant="secondary" disabled={busy} onClick={() => setShowCreate(true)}>
                <FolderPlus aria-hidden="true" />New test set
              </Button>
            </div>
          } />
      )}
      {version.data && (
        <ProfileEditor key={version.data.id} version={version.data} refetchVersion={version.refetch}
          data={data} capabilities={capabilities} api={api} act={act} busy={busy}
          actionEnabled={actionEnabled} proposal={proposal} progress={prepareByVersion[versionId]}
          preparationId={preparationId} setPreparationId={id => setPreparation({ versionId, id })} />
      )}
    </div>
  );
}
