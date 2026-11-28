import { getApiUrl } from '@/config/api';
import { SessionStore } from '@/storage/sessionStore';

/**
 * Standardized sign-out helper:
 * 1. Best-effort server-side revocation via POST /api/v1/auth/logout (2.5s timeout).
 * 2. Full local teardown of SecureStore tokens, SQLite session, and user-scoped caches.
 */
export async function performSignOut(): Promise<void> {
  const token = SessionStore.getToken();
  const refreshToken = SessionStore.getRefreshToken();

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

  await SessionStore.clearSession(true);
}
