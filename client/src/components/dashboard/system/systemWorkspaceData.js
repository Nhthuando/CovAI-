export function loadFrameworks(client, projectId, snapshotId, request) {
  return client.fetchQuery({
    queryKey: ["systemFrameworks", projectId, snapshotId],
    queryFn: () => request(projectId, snapshotId),
    staleTime: 10 * 60 * 1000,
    retry: false,
  });
}

// Summary retains the API envelope. Evidence endpoints already unwrap data.
export function workspaceData({
  summaryResponse, catalogResponse, draftResponse, plansResponse, setupResponse,
}) {
  return {
    summary: summaryResponse?.data ?? null,
    catalog: catalogResponse ?? null,
    draft: draftResponse ?? null,
    plans: Array.isArray(plansResponse) ? plansResponse : [],
    setup: setupResponse ?? null,
  };
}
