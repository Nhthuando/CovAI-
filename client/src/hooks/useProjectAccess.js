import { useQuery } from "@tanstack/react-query";
import { useAuth } from "./useAuth";
import { getProjectAccessApi } from "../services/projectMember.service";

export const projectAccessKey = (userId, projectId) => ["projectAccess", userId, projectId];

export function useProjectAccess(projectId) {
  const { userId } = useAuth();
  const query = useQuery({
    queryKey: projectAccessKey(userId, projectId),
    queryFn: () => getProjectAccessApi(projectId),
    enabled: !!userId && !!projectId,
    staleTime: 60000,
    refetchOnMount: true,
    refetchOnWindowFocus: true,
    refetchInterval: 60000,
    placeholderData: (prev) => prev,
    retry: (count, error) => (!error?.status || error?.status >= 500) && count < 3,
  });
  const isDeniedError = query.error?.status === 403 || query.error?.status === 404;
  const access = isDeniedError ? null : (query.data ?? null);
  return { ...query, access, role: access?.role, can: capability => !!access?.capabilities?.includes(capability) };
}
