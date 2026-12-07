import { useState, useEffect, useCallback } from "react";
import { queryClient } from "../lib/queryClient.js";
import {
  API_BASE,
  decodeAccessTokenPayload,
  getAccessToken,
  redirectToLogin,
  resolveNormalizedUserRoles,
} from "../lib/authSession.js";
import { getUserProfileApi } from "../services/user.service.js";
import {
  AUTH_PROVIDERS,
  normalizeAuthProvider,
  resolveVersionControlMode,
} from "../../../shared/versionControlMode.js";
import { SYSTEM_ROLES } from "../../../shared/systemRoles.js";
import { AUTH_MESSAGES } from "../../../shared/authValidation.js";

let inflightProfileToken = null;
let inflightProfilePromise = null;
let lastSyncedProfileToken = null;

export function readUserFromStorage() {
  const token = getAccessToken();
  if (!token) return null;

  try {
    const payload = decodeAccessTokenPayload(token);
    if (!payload) return null;

    let storedUser = null;
    try {
      storedUser = JSON.parse(localStorage.getItem("user") || "null");
    } catch {
      storedUser = null;
    }

    const authProvider =
      normalizeAuthProvider(payload.authProvider) ||
      normalizeAuthProvider(storedUser?.authProvider) ||
      AUTH_PROVIDERS.EMAIL;
    const vcMode = resolveVersionControlMode(authProvider);
    const roles = resolveNormalizedUserRoles(storedUser || {}, payload);

    return {
      id: payload.userId,
      email:
        payload.userEmail ||
        storedUser?.email ||
        localStorage.getItem("userEmail"),
      name:
        payload.userName ||
        storedUser?.name ||
        localStorage.getItem("userName"),
      authProvider,
      vcMode,
      githubLogin: storedUser?.githubLogin || null,
      githubScopes: Array.isArray(storedUser?.githubScopes)
        ? storedUser.githubScopes
        : [],
      hasGithubRepoWriteScope: Boolean(storedUser?.hasGithubRepoWriteScope),
      systemRole: roles.systemRole,
      isAdmin: roles.isAdmin,
      isSuperAdmin: roles.isSuperAdmin,
      isSuspended: roles.isSuspended,
      token,
    };
  } catch (e) {
    console.error("Failed to decode token:", e);
    return null;
  }
}

export function shouldHandleAuthStorageEvent(event) {
  if (!event) return true;
  if (
    event.type === "covai:auth-change" ||
    event.type === "covai:token-refreshed"
  ) {
    return true;
  }
  if (
    event.type === "storage" ||
    ("key" in event && event.key !== undefined)
  ) {
    return (
      event.key === null ||
      event.key === "token" ||
      event.key === "user"
    );
  }
  return true;
}

export async function syncCurrentUserProfile(token, { force = false } = {}) {
  if (!token || typeof window === "undefined" || typeof fetch !== "function") {
    return null;
  }
  if (inflightProfilePromise && inflightProfileToken === token) {
    return inflightProfilePromise;
  }
  if (!force && lastSyncedProfileToken === token) {
    return readUserFromStorage();
  }

  inflightProfileToken = token;
  inflightProfilePromise = (async () => {
    try {
      const raw = await getUserProfileApi();
      const profile = raw?.data?.id ? raw.data : raw;
      if (!profile || typeof profile !== "object") {
        return readUserFromStorage();
      }
      if (profile.isSuspended === true) {
        redirectToLogin({ notice: AUTH_MESSAGES.ACCOUNT_SUSPENDED });
        return null;
      }

      const tokenPayload = decodeAccessTokenPayload(token);
      const roles = resolveNormalizedUserRoles(profile, tokenPayload);

      let storedUser = {};
      try {
        storedUser = JSON.parse(localStorage.getItem("user") || "null") || {};
      } catch {
        storedUser = {};
      }

      const authProvider =
        normalizeAuthProvider(profile.authProvider) ||
        normalizeAuthProvider(storedUser.authProvider) ||
        normalizeAuthProvider(tokenPayload?.authProvider) ||
        AUTH_PROVIDERS.EMAIL;
      const vcMode = resolveVersionControlMode(authProvider);

      const nextStored = {
        ...storedUser,
        id: profile.id || storedUser.id || tokenPayload?.userId || null,
        name: profile.name ?? storedUser.name ?? "",
        email: profile.email ?? storedUser.email ?? "",
        authProvider,
        vcMode,
        githubLogin:
          profile.githubLogin !== undefined
            ? profile.githubLogin
            : (storedUser.githubLogin ?? null),
        githubScopes: Array.isArray(profile.githubScopes)
          ? profile.githubScopes
          : Array.isArray(storedUser.githubScopes)
            ? storedUser.githubScopes
            : [],
        hasGithubRepoWriteScope:
          profile.hasGithubRepoWriteScope !== undefined
            ? Boolean(profile.hasGithubRepoWriteScope)
            : Boolean(storedUser.hasGithubRepoWriteScope),
        systemRole: roles.systemRole,
        isAdmin: roles.isAdmin,
        isSuperAdmin: roles.isSuperAdmin,
        isSuspended: roles.isSuspended,
        token,
      };

      const changed =
        storedUser.systemRole !== nextStored.systemRole ||
        Boolean(storedUser.isAdmin) !== nextStored.isAdmin ||
        Boolean(storedUser.isSuperAdmin) !== nextStored.isSuperAdmin ||
        Boolean(storedUser.isSuspended) !== nextStored.isSuspended ||
        storedUser.name !== nextStored.name ||
        storedUser.email !== nextStored.email ||
        storedUser.githubLogin !== nextStored.githubLogin ||
        Boolean(storedUser.hasGithubRepoWriteScope) !==
          nextStored.hasGithubRepoWriteScope ||
        JSON.stringify(storedUser.githubScopes || []) !==
          JSON.stringify(nextStored.githubScopes);

      if (changed) {
        localStorage.setItem("user", JSON.stringify(nextStored));
        if (nextStored.name) localStorage.setItem("userName", nextStored.name);
        if (nextStored.email) {
          localStorage.setItem("userEmail", nextStored.email);
        }
        window.dispatchEvent(new Event("covai:auth-change"));
      }

      lastSyncedProfileToken = token;
      return readUserFromStorage();
    } catch (err) {
      console.warn("[useAuth] Failed to sync user profile:", err);
      throw err;
    } finally {
      if (inflightProfileToken === token) {
        inflightProfileToken = null;
        inflightProfilePromise = null;
      }
    }
  })();

  return inflightProfilePromise;
}

export const useAuth = () => {
  const [user, setUser] = useState(() => readUserFromStorage());
  const [isLoading, setIsLoading] = useState(false);

  const loadUserFromStorage = useCallback(() => {
    setUser(readUserFromStorage());
    setIsLoading(false);
  }, []);

  const login = useCallback((userData, token) => {
    queryClient.cancelQueries();
    queryClient.clear();
    lastSyncedProfileToken = null;
    inflightProfileToken = null;
    inflightProfilePromise = null;
    const authProvider =
      normalizeAuthProvider(userData?.authProvider) || AUTH_PROVIDERS.EMAIL;
    const vcMode = resolveVersionControlMode(authProvider);
    const roles = resolveNormalizedUserRoles(
      userData || {},
      decodeAccessTokenPayload(token),
    );
    const enrichedUser = {
      ...userData,
      authProvider,
      vcMode,
      systemRole: roles.systemRole,
      isAdmin: roles.isAdmin,
      isSuperAdmin: roles.isSuperAdmin,
      isSuspended: roles.isSuspended,
      token,
    };
    localStorage.setItem("token", token);
    localStorage.setItem("user", JSON.stringify(enrichedUser));
    setUser(enrichedUser);
    window.dispatchEvent(new Event("covai:auth-change"));
  }, []);

  const logout = useCallback(() => {
    const token = getAccessToken();
    lastSyncedProfileToken = null;
    inflightProfileToken = null;
    inflightProfilePromise = null;
    if (token) {
      fetch(`${API_BASE}/auth/logout`, {
        method: "POST",
        credentials: "include",
        headers: { Authorization: `Bearer ${token}` },
      }).catch((err) => {
        console.warn("[useAuth] Logout request warning:", err);
      });
    }
    queryClient.cancelQueries();
    queryClient.clear();
    localStorage.removeItem("token");
    localStorage.removeItem("user");
    localStorage.removeItem("userName");
    localStorage.removeItem("userEmail");
    Object.keys(localStorage)
      .filter((key) => key.startsWith("latestSnapshot_"))
      .forEach((key) => localStorage.removeItem(key));
    Object.keys(sessionStorage)
      .filter(
        (key) =>
          key.startsWith("covai_running_processes") ||
          key.startsWith("covai_snapshot_suggestions_"),
      )
      .forEach((key) => sessionStorage.removeItem(key));
    window.dispatchEvent(new Event("covai:auth-change"));

    // Clear any other potential auth keys if they exist
    // Ensure state is fully reset
    setUser(null);

    // Force reload or redirect handled by component using useAuth
  }, []);

  useEffect(() => {
    const handleStorageChange = (event) => {
      if (!shouldHandleAuthStorageEvent(event)) {
        return;
      }
      const nextUser = readUserFromStorage();
      if (!nextUser) {
        lastSyncedProfileToken = null;
      }
      setUser((prevUser) => {
        const identityChanged =
          (prevUser?.id || null) !== (nextUser?.id || null);
        if (identityChanged || !nextUser) {
          lastSyncedProfileToken = null;
          queryClient.cancelQueries();
          queryClient.clear();
        }
        return nextUser;
      });
      setIsLoading(false);
    };
    const handleTokenRefreshed = () => {
      setUser(readUserFromStorage());
    };
    window.addEventListener("storage", handleStorageChange);
    window.addEventListener("covai:auth-change", handleStorageChange);
    window.addEventListener("covai:token-refreshed", handleTokenRefreshed);
    return () => {
      window.removeEventListener("storage", handleStorageChange);
      window.removeEventListener("covai:auth-change", handleStorageChange);
      window.removeEventListener("covai:token-refreshed", handleTokenRefreshed);
    };
  }, []);

  const currentToken = user?.token || null;

  useEffect(() => {
    if (!currentToken || currentToken === lastSyncedProfileToken) {
      return;
    }
    syncCurrentUserProfile(currentToken).catch((err) => {
      console.warn("[useAuth] Background profile sync failed:", err);
    });
  }, [currentToken]);

  const revalidateProfile = useCallback(
    async ({ force = false } = {}) => {
      const activeToken = currentToken || getAccessToken();
      if (!activeToken) return null;
      return syncCurrentUserProfile(activeToken, { force });
    },
    [currentToken],
  );

  const authProvider = user?.authProvider || null;
  const vcMode = user ? resolveVersionControlMode(authProvider) : null;

  return {
    user,
    isLoading,
    isAuthenticated: !!user,
    userId: user?.id,
    token: user?.token,
    authProvider,
    vcMode,
    systemRole: user?.systemRole || (user ? SYSTEM_ROLES.USER : null),
    isAdmin: Boolean(user?.isAdmin),
    isSuperAdmin: Boolean(user?.isSuperAdmin),
    isSuspended: Boolean(user?.isSuspended),
    isGitHubSession: authProvider === AUTH_PROVIDERS.GITHUB,
    isEmailSession: Boolean(user) && authProvider !== AUTH_PROVIDERS.GITHUB,
    login,
    logout,
    refresh: loadUserFromStorage,
    revalidateProfile,
  };
};
