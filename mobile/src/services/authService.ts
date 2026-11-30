import { getApiUrl } from '@/config/api';
import { SessionStore } from '@/storage/sessionStore';

/**
 * Standardized sign-out helper:
 * 1. Immediately tear down local tokens, SQLite session, and user-scoped caches.
 * 2. Best-effort server-side revocation via POST /api/v1/auth/logout (2.5s timeout).
 */
export async function performSignOut(): Promise<void> {
  const token = SessionStore.getToken();
  const refreshToken = SessionStore.getRefreshToken();

  // Clear local auth first so navigation to sign-in never waits on network
  // availability or a slow logout endpoint.
  await SessionStore.clearSession(true);

  if (token) {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 2500) : null;
    try {
      await fetch(getApiUrl('/api/v1/auth/logout'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ refresh_token: refreshToken || null }),
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch {
      // Offline or unreachable server: proceed with local teardown
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

}
