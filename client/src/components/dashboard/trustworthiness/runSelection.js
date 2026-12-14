// Which saved connection and question set a run uses. Versions are kept on the server; people never have to pick one.
const time = value => Date.parse(value) || 0;

export function latestConnections(targets = []) {
  return targets.filter(target => !target.archivedAt && target.versions?.length)
    .map(target => ({
      targetId: target.id,
      name: target.name || 'Chatbot',
      version: target.versions.reduce((newest, item) => (item.version > newest.version ? item : newest)),
    }))
    .sort((a, b) => time(b.version.createdAt) - time(a.version.createdAt));
}

export function latestQuestionSets(profiles = []) {
  return profiles.filter(profile => !profile.archivedAt)
    .map(profile => {
      const approved = (profile.versions || []).filter(version => version.status === 'APPROVED');
      return approved.length ? {
        profileId: profile.id,
        name: profile.name,
        version: approved.reduce((newest, item) => (item.version > newest.version ? item : newest)),
      } : null;
    })
    .filter(Boolean)
    .sort((a, b) => time(b.version.approvedAt) - time(a.version.approvedAt));
}

export function connectionForRun(targets = [], targetVersionId) {
  const owner = targets.find(target => target.versions?.some(version => version.id === targetVersionId));
  return owner ? latestConnections([owner])[0] || null : null;
}

function connectionRoute({ version }) {
  if (version.config?.executionMode !== 'EXTERNAL_URL') return version.config?.endpointPath || '';
  try {
    return new URL(version.config.endpoint).host;
  } catch {
    return version.config.endpoint || '';
  }
}

export function connectionLabel(item, items) {
  const sameName = items.filter(other => other.name === item.name);
  if (sameName.length < 2) return item.name;
  const route = connectionRoute(item);
  const same = sameName.filter(other => connectionRoute(other) === route);
  return [item.name, route, same.length > 1 && `#${same.indexOf(item) + 1}`].filter(Boolean).join(' · ');
}

export function connectionState(version) {
  if (version && version.connectionVerified !== false) return 'TESTED';
  return version?.connectionTest?.status === 'FAILED' ? 'FAILED' : 'UNTESTED';
}
