/**
 * Centralized API & Networking Configuration for Klasio Mobile.
 */
import { SessionStore } from '../storage/sessionStore.ts';

const getApiBaseUrl = (): string => {
  const isDev = typeof __DEV__ !== 'undefined' ? Boolean(__DEV__) : process.env.NODE_ENV !== 'production';
  const envUrl = process.env.EXPO_PUBLIC_API_URL?.trim();

  if (!isDev) {
    if (!envUrl || envUrl.includes('127.0.0.1') || envUrl.includes('localhost')) {
      throw new Error(
        '[API Config] EXPO_PUBLIC_API_URL must be configured to a non-loopback HTTPS/API URL for non-dev builds.'
      );
    }
    return envUrl.replace(/\/+$/, '');
  }

  if (envUrl) {
    return envUrl.replace(/\/+$/, '');
  }

  return 'http://127.0.0.1:8000';
};

export const API_BASE_URL = getApiBaseUrl();

export const getApiUrl = (path: string): string => {
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${API_BASE_URL}${cleanPath}`;
};

let refreshInFlight: Promise<string | null> | null = null;

async function refreshAccessToken(): Promise<string | null> {
  if (refreshInFlight) {
    return refreshInFlight;
  }

  refreshInFlight = (async () => {
    const refreshToken = SessionStore.getRefreshToken();
    if (!refreshToken) {
      await SessionStore.clearSession(true);
      return null;
    }

    try {
      const res = await fetch(getApiUrl('/api/v1/auth/refresh'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: refreshToken }),
      });
      if (!res.ok) {
        await SessionStore.clearSession(true);
        return null;
      }
      const data = await res.json();
      if (!data?.access_token || !data?.user) {
        await SessionStore.clearSession(true);
        return null;
      }
      const expiresAt =
        typeof data.expires_in === 'number' && data.expires_in > 0
          ? new Date(Date.now() + data.expires_in * 1000).toISOString()
          : undefined;
      const currentUser = SessionStore.getUser();
      const roleAssignments = Array.isArray(data.user.role_assignments)
        ? data.user.role_assignments.map((ra: any) => ({
            roleTemplateCode: ra.role_template_code ?? ra.roleTemplateCode,
            roleTemplateName: ra.role_template_name ?? ra.roleTemplateName,
            scopeType: ra.scope_type ?? ra.scopeType,
            departmentCode: ra.department_code ?? ra.departmentCode,
            validFrom: ra.valid_from ? String(ra.valid_from) : ra.validFrom,
            validUntil: ra.valid_until ? String(ra.valid_until) : ra.validUntil,
          }))
        : currentUser?.roleAssignments;

      await SessionStore.setSession({
        token: data.access_token,
        refreshToken: data.refresh_token ?? refreshToken,
        expiresAt,
        user: {
          ...(currentUser || {}),
          id: data.user.id ?? currentUser?.id,
          institutionalId: data.user.institutional_id ?? currentUser?.institutionalId,
          email: data.user.email ?? currentUser?.email,
          fullName: data.user.full_name ?? currentUser?.fullName,
          role: data.user.role ?? currentUser?.role,
          faceRegistrationState: data.user.face_registration_state ?? currentUser?.faceRegistrationState,
          permissions: Array.isArray(data.user.permissions) ? data.user.permissions : currentUser?.permissions,
          institutionId: data.user.institution_id ?? currentUser?.institutionId,
          membershipId: data.user.membership_id ?? currentUser?.membershipId,
          authorizationVersion: data.user.authorization_version ?? currentUser?.authorizationVersion,
          authorizationSnapshot: data.user.authorization_snapshot ?? currentUser?.authorizationSnapshot,
          roleAssignments,
        },
      });
      return data.access_token as string;
    } catch {
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

/**
 * Centralized authenticated fetch helper that attaches Bearer JWT & X-Institution-ID,
 * proactively refreshes expired tokens, handles 401 token refresh once, and clears session if refresh fails.
 */
export async function authenticatedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const url = path.startsWith('http://') || path.startsWith('https://') ? path : getApiUrl(path);
  const buildHeaders = (token?: string) => {
    const headers = new Headers(init.headers || {});
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    } else {
      headers.delete('Authorization');
    }
    const instId = SessionStore.getUser()?.institutionId;
    if (instId && !headers.has('X-Institution-ID')) {
      headers.set('X-Institution-ID', instId);
    }
    return headers;
  };

  if (!SessionStore.getToken()) {
    await SessionStore.initFromStorage();
  }

  let session = SessionStore.getSession();
  let token = session?.token;
  if (
    session?.expiresAt &&
    new Date(session.expiresAt).getTime() <= Date.now() &&
    SessionStore.getRefreshToken()
  ) {
    const refreshed = await refreshAccessToken();
    if (refreshed) {
      token = refreshed;
    }
  }

  let response = await fetch(url, { ...init, headers: buildHeaders(token) });

  if (response.status === 401 && (token || SessionStore.getRefreshToken())) {
    const newToken = await refreshAccessToken();
    if (newToken) {
      response = await fetch(url, { ...init, headers: buildHeaders(newToken) });
    }
  }

  return response;
}
