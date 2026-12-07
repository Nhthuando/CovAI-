import { ProjectEditorProvider } from './ProjectEditorProvider';
const registry = new Map();
const key = scope => JSON.stringify([scope.userId, scope.projectId, scope.snapshotId, scope.path]);
export function acquireEditor(scope) {
  const id = key(scope);
  let entry = registry.get(id);
  if (!entry) { entry = { provider: new ProjectEditorProvider(scope), refs: 0 }; registry.set(id, entry); }
  clearTimeout(entry.timer); entry.refs++;
  return { provider: entry.provider, release: () => { entry.refs--; if (!entry.refs) entry.timer = setTimeout(() => { entry.provider.dispose(); registry.delete(id); }, 250); } };
}
export async function flushProjectEditors(projectId, snapshotId, path) {
  await Promise.all([...registry.values()].map(entry => entry.provider)
    .filter(provider => provider.scope.projectId === projectId && provider.scope.snapshotId === snapshotId && (!path || [provider.scope.path, provider.identity?.path].includes(path)))
    .map(provider => provider.flushPending()));
}
export async function flushMatchingEditors(url) {
  const providers = [...registry.values()]
    .map(entry => entry.provider)
    .filter(provider => url.includes(provider.scope.projectId) || url.includes(provider.scope.snapshotId));
  await Promise.all(providers.map(provider => provider.flushPending()));
}
export async function saveCollaborativeSnapshotFile(snapshotId, path, content) {
  const provider = [...registry.values()].map(entry => entry.provider).find(value => value.scope.snapshotId === snapshotId && [value.scope.path, value.identity?.path].includes(path));
  return provider ? saveActiveCollaborativeFile(provider.scope.projectId, snapshotId, path, content) : null;
}
export async function saveActiveCollaborativeFile(projectId, snapshotId, path, content) {
  const provider = [...registry.values()].map(entry => entry.provider).find(value => value.scope.projectId === projectId && value.scope.snapshotId === snapshotId && [value.scope.path, value.identity?.path].includes(path));
  if (!provider) return null;
  if (provider.doc?.getText('content').toString() !== content) throw new Error('Shared changes arrived. Review the current file before saving.');
  const result = await provider.save();
  return { success: true, data: { snapshotId, path, workspaceRevision: result.workspaceRevision, version: undefined, collaborative: true } };
}
export function reopenCleanProjectEditors(projectId, snapshotId = null, updatedFiles = null) {
  if (!projectId) return;
  const filterSet = Array.isArray(updatedFiles) && updatedFiles.length > 0
    ? new Set(updatedFiles.map(entry => String(entry || '').replaceAll('\\', '/').replace(/^\/+/, '')).filter(Boolean))
    : null;
  for (const { provider } of registry.values()) {
    if (!provider || provider.disposed || provider.blocked || provider.opening) continue;
    if (provider.scope.projectId !== projectId) continue;
    if (snapshotId && provider.scope.snapshotId && provider.scope.snapshotId !== snapshotId) continue;
    const normPath = String(provider.scope.path || provider.identity?.path || '').replaceAll('\\', '/').replace(/^\/+/, '');
    if (filterSet && !filterSet.has(normPath)) continue;
    const isDirty = provider.queue.length > 0 || provider.revision !== provider.checkpointRevision;
    if (isDirty) continue;
    void provider.reopen();
  }
}
