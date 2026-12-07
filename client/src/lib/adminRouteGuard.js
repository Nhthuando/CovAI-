/**
 * Pure state-transition decision for AdminRoute in App.jsx.
 * Fails closed whenever server verification is unresolved, errored, or denied,
 * while avoiding unmounting AdminPage during background token rotation for the
 * same already-verified admin userId.
 *
 * @param {{ token: string | null, userId: string | null, resolved: boolean, isAdmin: boolean }} authCheck
 * @param {{ token: string | null, userId: string | null }} current
 * @returns {"unauthenticated" | "checking" | "allowed" | "denied"}
 */
export function resolveAdminRoutePhase(authCheck, { token, userId } = {}) {
  if (!token) {
    return "unauthenticated";
  }

  const normalizedUserId = userId || null;
  const verifiedUserId = authCheck?.userId || null;
  const sameUser = normalizedUserId
    ? verifiedUserId === normalizedUserId
    : !verifiedUserId && authCheck?.token === token;

  if (!authCheck?.resolved || !sameUser) {
    return "checking";
  }

  if (authCheck.token !== token) {
    return authCheck.isAdmin ? "allowed" : "checking";
  }

  return authCheck.isAdmin ? "allowed" : "denied";
}
