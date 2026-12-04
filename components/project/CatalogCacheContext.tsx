"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";

interface CatalogCacheValue {
  get: <T>(key: string) => T | undefined;
  set: <T>(key: string, data: T, revalidateOn?: unknown) => void;
  isFresh: (key: string, revalidateOn?: unknown) => boolean;
}

const CatalogCacheContext = createContext<CatalogCacheValue | null>(null);
const CACHE_TTL_MS = 30_000;

interface CacheEntry {
  data: unknown;
  savedAt: number;
  revalidateOn: unknown;
}

/**
 * An in-memory cache that lives in the project layout (above the routed
 * Catalogue/Brands/Inspiration pages), so it survives switching between
 * those tabs. Each tab shows its last-fetched data instantly on remount
 * instead of a fresh loading skeleton, then silently revalidates - this is
 * what makes tab switching feel instant instead of re-fetching every time.
 * Reset automatically on project switch since AppShell is remounted with
 * `key={projectId}` there.
 */
export function CatalogCacheProvider({ children }: { children: React.ReactNode }) {
  const cacheRef = useRef(new Map<string, CacheEntry>());

  const get = useCallback(<T,>(key: string) => cacheRef.current.get(key)?.data as T | undefined, []);
  const set = useCallback(<T,>(key: string, data: T, revalidateOn?: unknown) => {
    cacheRef.current.set(key, { data, savedAt: Date.now(), revalidateOn });
  }, []);
  const isFresh = useCallback((key: string, revalidateOn?: unknown) => {
    const entry = cacheRef.current.get(key);
    return Boolean(
      entry &&
      Object.is(entry.revalidateOn, revalidateOn) &&
      Date.now() - entry.savedAt < CACHE_TTL_MS,
    );
  }, []);

  return <CatalogCacheContext.Provider value={{ get, set, isFresh }}>{children}</CatalogCacheContext.Provider>;
}

export function useCatalogCache() {
  const ctx = useContext(CatalogCacheContext);
  if (!ctx) throw new Error("useCatalogCache must be used within CatalogCacheProvider");
  return ctx;
}

/**
 * Stale-while-revalidate data fetching scoped to the shared CatalogCache.
 * `revalidateOn` (e.g. catalogVersion) triggers a background refetch of the
 * same key without clearing what's currently shown.
 */
export function useCachedList<T>(key: string, fetchFn: () => Promise<T>, revalidateOn: unknown): {
  data: T | undefined;
  loading: boolean;
} {
  const cache = useCatalogCache();
  const [data, setData] = useState<T | undefined>(() => cache.get<T>(key));
  const [loading, setLoading] = useState(() => cache.get<T>(key) === undefined);

  useEffect(() => {
    let cancelled = false;
    const cached = cache.get<T>(key);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync to the cache entry for this key before revalidating
    setData(cached);
    setLoading(cached === undefined);
    if (cache.isFresh(key, revalidateOn)) return () => { cancelled = true; };

    fetchFn()
      .then((result) => {
        if (cancelled) return;
        cache.set(key, result, revalidateOn);
        setData(result);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fetchFn is recreated each render by design; key + revalidateOn fully describe when to refetch
  }, [key, revalidateOn]);

  return { data, loading };
}
