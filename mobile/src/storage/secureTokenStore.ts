/**
 * Hardware-backed secure token storage wrapper using expo-secure-store.
 * Falls back to an in-memory map in Node.js test environments where native
 * expo-secure-store is unavailable, and supports test overrides.
 */

const ACCESS_TOKEN_KEY = 'klasio_access_token';
const REFRESH_TOKEN_KEY = 'klasio_refresh_token';

export interface SecureStoreAdapter {
  getItemAsync(key: string): Promise<string | null>;
  setItemAsync(key: string, value: string): Promise<void>;
  deleteItemAsync(key: string): Promise<void>;
}

const memoryFallback = new Map<string, string>();
let customAdapterOverride: SecureStoreAdapter | null = null;
let cachedNativeAdapter: SecureStoreAdapter | null | undefined = undefined;

async function resolveAdapter(): Promise<SecureStoreAdapter> {
  if (customAdapterOverride) {
    return customAdapterOverride;
  }
  if (cachedNativeAdapter === undefined) {
    try {
      const moduleName = 'expo-secure-store';
      const mod: any = await import(moduleName);
      if (mod && typeof mod.getItemAsync === 'function') {
        cachedNativeAdapter = {
          getItemAsync: (k: string) => mod.getItemAsync(k),
          setItemAsync: (k: string, v: string) => mod.setItemAsync(k, v),
          deleteItemAsync: (k: string) => mod.deleteItemAsync(k),
        };
      } else {
        cachedNativeAdapter = null;
      }
    } catch {
      cachedNativeAdapter = null;
    }
  }
  if (cachedNativeAdapter) {
    return cachedNativeAdapter;
  }
  return {
    async getItemAsync(key: string): Promise<string | null> {
      return memoryFallback.get(key) ?? null;
    },
    async setItemAsync(key: string, value: string): Promise<void> {
      memoryFallback.set(key, value);
    },
    async deleteItemAsync(key: string): Promise<void> {
      memoryFallback.delete(key);
    },
  };
}

export const SecureTokenStore = {
  setAdapterForTesting(adapter: SecureStoreAdapter | null): void {
    customAdapterOverride = adapter;
    memoryFallback.clear();
  },

  async saveTokens(accessToken: string, refreshToken?: string): Promise<void> {
    const adapter = await resolveAdapter();
    await adapter.setItemAsync(ACCESS_TOKEN_KEY, accessToken);
    if (refreshToken) {
      await adapter.setItemAsync(REFRESH_TOKEN_KEY, refreshToken);
    } else {
      await adapter.deleteItemAsync(REFRESH_TOKEN_KEY);
    }
  },

  async getTokens(): Promise<{ accessToken: string | null; refreshToken: string | null }> {
    const adapter = await resolveAdapter();
    const [accessToken, refreshToken] = await Promise.all([
      adapter.getItemAsync(ACCESS_TOKEN_KEY),
      adapter.getItemAsync(REFRESH_TOKEN_KEY),
    ]);
    return { accessToken, refreshToken };
  },

  async clearTokens(): Promise<void> {
    const adapter = await resolveAdapter();
    await Promise.all([
      adapter.deleteItemAsync(ACCESS_TOKEN_KEY),
      adapter.deleteItemAsync(REFRESH_TOKEN_KEY),
    ]);
  },
};
