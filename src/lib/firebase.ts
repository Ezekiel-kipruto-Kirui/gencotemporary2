/**
 * Genco Firebase Client — HTTP-only data access layer.
 *
 * The React app NEVER reads/writes Firebase RTDB directly.
 * All operations go through Firebase Cloud Functions via HTTP.
 *
 * Only `firebase/auth` is used client-side (for sign-in & ID tokens).
 */

import { initializeApp, getApps, getApp } from "firebase/app";
import { getAuth } from "firebase/auth";
import {
  cacheKey,
  installStorageQuotaGuard,
  readCachedValue,
  readCachedValueTiered,
  reclaimStorageForCriticalWrites,
  removeCachedValue,
  removeMemoryCache,
  invalidateMemoryCacheByPrefix,
  writeCachedValue,
  writeCachedValueTiered,
} from "@/lib/data-cache";
import { getProgrammeQueryValues } from "@/lib/programme-access";

// --- Types ---

export type DatabaseRecord<T> = T & { id: string };

/** Fake snapshot for onValue callback compatibility */
interface FakeSnapshot {
  exists: () => boolean;
  val: () => Record<string, any> | null;
  key: string | null;
  forEach: (callback: (snapshot: FakeSnapshot) => boolean | void) => boolean;
}

// --- Config (Auth only — NO database URL needed on client) ---

// Validate required env vars early — missing vars cause cryptic "auth/invalid-credential" errors
const requiredEnvVars = [
  "VITE_API_KEY",
  "VITE_AUTH_DOMAIN",
  "VITE_PROJECT_ID",
  "VITE_APP_ID",
] as const;

const missingVars = requiredEnvVars.filter(
  (key) => !import.meta.env[key] || import.meta.env[key]?.startsWith("your_")
);

if (missingVars.length > 0) {
  console.error(
    `[Genco] FATAL: Missing Firebase environment variables: ${missingVars.join(", ")}\n` +
    `Copy .env.example to .env and fill in your Firebase project credentials.\n` +
    `Get them from: Firebase Console → Project Settings → General → Your apps → Web app`
  );
}

if (import.meta.env.VITE_PROJECT_ID && import.meta.env.VITE_PROJECT_ID !== "genco-export") {
  console.error(
    `[Genco] FATAL: VITE_PROJECT_ID is "${import.meta.env.VITE_PROJECT_ID}" but must be "genco-export".\n` +
    `User accounts are registered in the genco-export Firebase project — using a different project causes auth/invalid-credential errors.`
  );
}

const firebaseConfig = {
  apiKey: import.meta.env.VITE_API_KEY,
  authDomain: import.meta.env.VITE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_PROJECT_ID,
  // databaseURL removed — client never accesses RTDB directly
  storageBucket: import.meta.env.VITE_STORAGE_BUCKET,
  appId: import.meta.env.VITE_APP_ID,
};

// --- Auth-only Initialization ---

installStorageQuotaGuard();
const app = !getApps().length ? initializeApp(firebaseConfig) : getApp();
export const auth = getAuth(app);

reclaimStorageForCriticalWrites();

const secondaryApp = initializeApp(firebaseConfig, "Secondary");
export const secondaryAuth = getAuth(secondaryApp);

// Analytics removed — not needed for dashboard, saves bundle size

import {
  buildCloudFunctionUrl,
} from "@/lib/cloud-functions";

// --- HTTP Helpers ---

const getIdToken = async (): Promise<string> => {
  const token = await auth.currentUser?.getIdToken();
  if (!token) throw new Error("Not authenticated");
  return token;
};

const apiGet = async <T = any>(endpoint: string, params?: Record<string, string>, extraHeaders?: Record<string, string>): Promise<T> => {
  const token = await getIdToken();
  const url = new URL(buildCloudFunctionUrl(endpoint));
  if (params) Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const headers: Record<string, string> = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  if (extraHeaders) Object.assign(headers, extraHeaders);
  const res = await fetch(url.toString(), { headers });
  if (res.status === 304) throw new Error("NOT_MODIFIED");
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json();
};

const apiPost = async <T = any>(endpoint: string, body: any): Promise<T> => {
  const token = await getIdToken();
  const res = await fetch(buildCloudFunctionUrl(endpoint), {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `HTTP ${res.status}`);
  }
  return res.json();
};

const apiDelete = async (endpoint: string, params: Record<string, string>): Promise<void> => {
  const token = await getIdToken();
  const url = new URL(buildCloudFunctionUrl(endpoint));
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  const res = await fetch(url.toString(), {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `HTTP ${res.status}`);
  }
};

// --- Server data proxy (with version-based 304 support) ---

interface ServerDataResponse {
  version: number;
  count: number;
  data: any[];
}

/**
 * Version metadata stored alongside cached records.
 * When TTL expires and a re-fetch is due, we send this version
 * as `sinceVersion` so the server can return 304 if nothing changed.
 *
 * NOTE: This does NOT reduce backend read cost — the server still
 * reads RTDB to compute the version. It only reduces response
 * payload size and client-side parse/cache-write work.
 */
const versionStore = new Map<string, number>();

const VERSION_CACHE_KEY_PREFIX = "collection:version:";

const storeVersion = (cacheName: string, version: number): void => {
  versionStore.set(cacheName, version);
  // Persist to localStorage so version survives page reload within the session
  try {
    localStorage.setItem(VERSION_CACHE_KEY_PREFIX + cacheName, String(version));
  } catch {
    // Ignore — version is optional optimization
  }
};

const loadVersion = (cacheName: string): number | undefined => {
  const inMemory = versionStore.get(cacheName);
  if (inMemory !== undefined) return inMemory;
  try {
    const stored = localStorage.getItem(VERSION_CACHE_KEY_PREFIX + cacheName);
    if (stored) {
      const v = Number(stored);
      if (Number.isFinite(v)) {
        versionStore.set(cacheName, v);
        return v;
      }
    }
  } catch {
    // Ignore
  }
  return undefined;
};

const clearVersion = (cacheName: string): void => {
  versionStore.delete(cacheName);
  try {
    localStorage.removeItem(VERSION_CACHE_KEY_PREFIX + cacheName);
  } catch {
    // Ignore
  }
};

/** Clear versions matching a prefix (used on write invalidation) */
const clearVersionsByPrefix = (prefix: string): void => {
  for (const key of [...versionStore.keys()]) {
    if (key.startsWith(prefix)) versionStore.delete(key);
  }
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(VERSION_CACHE_KEY_PREFIX)) {
        const cacheName = k.slice(VERSION_CACHE_KEY_PREFIX.length);
        if (cacheName.startsWith(prefix)) keysToRemove.push(k);
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
  } catch {
    // Ignore
  }
};

const fetchFromServer = async (
  collectionPath: string,
  programme?: string,
  sinceVersion?: number,
): Promise<ServerDataResponse | null> => {
  try {
    const params: Record<string, string> = { path: collectionPath };
    if (programme) params.programme = programme;
    if (sinceVersion !== undefined && Number.isFinite(sinceVersion)) {
      params.sinceVersion = String(sinceVersion);
    }

    const result = await apiGet<ServerDataResponse>("/api/data", params);
    return result;
  } catch (err) {
    if (err instanceof Error && err.message === "NOT_MODIFIED") return null;
    console.error(`Server fetch failed for ${collectionPath}:`, err);
    return null;
  }
};

// --- Client-side Cache ---

const TTL_ACTIVE = 5 * 60 * 1000;    // 5 minutes for live/transactional data
const TTL_STABLE = 30 * 60 * 1000;   // 30 minutes for rarely-changing data
const SERVER_CACHE_TTL_MS = 3 * 60 * 1000;

/** Collections that rarely change — use longer TTL */
const STABLE_COLLECTIONS = ["users", "programmes", "fieldTeam"];

/** Pick TTL based on collection path */
const getTtlForPath = (path: string): number =>
  STABLE_COLLECTIONS.some((c) => path.includes(c)) ? TTL_STABLE : TTL_ACTIVE;
const inFlightRequests = new Map<string, Promise<DatabaseRecord<any>[]>>();

const buildCacheKey = (path: string, scope = "all") =>
  cacheKey("collection", auth.currentUser?.uid || "anon", path, scope);

const serverResponseToRecords = <T = Record<string, any>>(
  response: ServerDataResponse,
): DatabaseRecord<T>[] =>
  (response.data || []).map((item: any) => ({
    id: item.id,
    ...item,
  })) as DatabaseRecord<T>[];

// --- Public API: Collection Fetchers (replace direct RTDB reads) ---

/** Track cache hits for debugging */
const _cacheDebug = {
  hits: 0,
  misses: 0,
};

/**
 * Fetch a full collection via Cloud Functions (cache-first).
 * Replaces the old direct `get(ref(db, path))` pattern.
 */
export const fetchCollection = async <T = Record<string, any>>(
  path: string,
  ttlMs?: number,
): Promise<DatabaseRecord<T>[]> => {
  const effectiveTtl = ttlMs ?? getTtlForPath(path);
  const cacheName = buildCacheKey(path);
  const cached = readCachedValueTiered<DatabaseRecord<T>[]>(cacheName, effectiveTtl);
  if (cached) {
    _cacheDebug.hits++;
    console.log(`[Genco Cache HIT] ${path} (${_cacheDebug.hits} total hits)`);
    return cached;
  }

  _cacheDebug.misses++;
  console.log(`[Genco Cache MISS] ${path} — fetching from server (${_cacheDebug.misses} total misses)`);

  const inFlight = inFlightRequests.get(cacheName);
  if (inFlight) return inFlight as Promise<DatabaseRecord<T>[]>;

  const request = (async () => {
    // Go through Cloud Functions, sending last-seen version for 304 support
    const lastVersion = loadVersion(cacheName);
    const serverResult = await fetchFromServer(path, undefined, lastVersion);
    if (!serverResult) {
      // 304 Not Modified — data unchanged, refresh TTL by re-writing timestamp
      console.log(`[Genco Cache 304] ${path} — data unchanged, TTL refreshed`);
      const cached = readCachedValue<DatabaseRecord<T>[]>(cacheName, effectiveTtl * 2);
      if (cached) {
        writeCachedValueTiered(cacheName, cached);
      }
      return cached || [];
    }
    const records = serverResponseToRecords<T>(serverResult);
    writeCachedValueTiered(cacheName, records);
    storeVersion(cacheName, serverResult.version);
    console.log(`[Genco Cache WRITE] ${path} → ${records.length} records (v=${serverResult.version})`);
    return records;
  })();

  inFlightRequests.set(cacheName, request);
  try {
    return await request;
  } finally {
    inFlightRequests.delete(cacheName);
  }
};

/**
 * Fetch collection filtered by programme via Cloud Functions.
 */
export const fetchCollectionByProgramme = async <T = Record<string, any>>(
  path: string,
  programme: string,
  ttlMs?: number,
): Promise<DatabaseRecord<T>[]> => {
  const normalized = programme.trim().toUpperCase();
  if (!normalized) return [];

  const effectiveTtl = ttlMs ?? getTtlForPath(path);
  const cacheName = buildCacheKey(path, `programme:${normalized}`);
  const cached = readCachedValueTiered<DatabaseRecord<T>[]>(cacheName, effectiveTtl);
  if (cached) {
    _cacheDebug.hits++;
    console.log(`[Genco Cache HIT] ${path}?programme=${normalized} (${_cacheDebug.hits} total hits)`);
    return cached;
  }

  _cacheDebug.misses++;
  console.log(`[Genco Cache MISS] ${path}?programme=${normalized} — fetching from server`);

  const inFlight = inFlightRequests.get(cacheName);
  if (inFlight) return inFlight as Promise<DatabaseRecord<T>[]>;

  const request = (async () => {
    const lastVersion = loadVersion(cacheName);
    const serverResult = await fetchFromServer(path, normalized, lastVersion);
    if (!serverResult) {
      // 304 Not Modified — data unchanged, refresh TTL
      console.log(`[Genco Cache 304] ${path}?programme=${normalized} — data unchanged, TTL refreshed`);
      const cached = readCachedValue<DatabaseRecord<T>[]>(cacheName, effectiveTtl * 2);
      if (cached) {
        writeCachedValueTiered(cacheName, cached);
      }
      return cached || [];
    }
    const records = serverResponseToRecords<T>(serverResult);
    writeCachedValueTiered(cacheName, records);
    storeVersion(cacheName, serverResult.version);
    console.log(`[Genco Cache WRITE] ${path}?programme=${normalized} → ${records.length} records (v=${serverResult.version})`);
    return records;
  })();

  inFlightRequests.set(cacheName, request);
  try {
    return await request;
  } finally {
    inFlightRequests.delete(cacheName);
  }
};

/**
 * Fetch collection filtered by multiple programmes via Cloud Functions.
 */
export const fetchCollectionByProgrammes = async <T = Record<string, any>>(
  path: string,
  programmes: readonly string[],
  ttlMs?: number,
): Promise<DatabaseRecord<T>[]> => {
  // Normalize using the same logic as programme-access.ts normalizeProgramme:
  // "kpmd" → "KPMD", "range" → "RANGE", "KPMD-2"/"KPMD 2"/"kpmd 2" → "KPMD 2"
  const normalizeOne = (p: string): string => {
    const trimmed = p.trim().toUpperCase();
    if (trimmed === "KPMD 2" || trimmed === "KPMD-2") return "KPMD 2";
    return trimmed;
  };
  const normalized = Array.from(
    new Set(programmes.map(normalizeOne).filter(Boolean)),
  );
  if (normalized.length === 0) return [];
  if (normalized.length === 1) return fetchCollectionByProgramme<T>(path, normalized[0], ttlMs);

  const effectiveTtl = ttlMs ?? getTtlForPath(path);
  const cacheName = buildCacheKey(path, `programmes:${normalized.join("|")}`);
  const cached = readCachedValueTiered<DatabaseRecord<T>[]>(cacheName, effectiveTtl);
  if (cached) return cached;

  const inFlight = inFlightRequests.get(cacheName);
  if (inFlight) return inFlight as Promise<DatabaseRecord<T>[]>;

  const request = (async () => {
    // Fetch all (no programme filter) — server returns everything, we can let it handle it
    // or fetch per programme and merge
    const allProgrammes = ["KPMD", "RANGE", "KPMD 2"];
    const isAll = allProgrammes.every((p) => normalized.includes(p));

    if (isAll) {
      const lastVersion = loadVersion(cacheName);
      const serverResult = await fetchFromServer(path, undefined, lastVersion);
      if (!serverResult) {
        // 304 — data unchanged, refresh TTL
        const cached = readCachedValue<DatabaseRecord<T>[]>(cacheName, effectiveTtl * 2);
        if (cached) writeCachedValueTiered(cacheName, cached);
        return cached || [];
      }
      const records = serverResponseToRecords<T>(serverResult);
      writeCachedValueTiered(cacheName, records);
      storeVersion(cacheName, serverResult.version);
      return records;
    }

    // Fan-out: fetch per programme and merge.
    // This path fires when the user's accessible programmes are a subset of all 3,
    // OR when programme names don't match the hardcoded list exactly.
    // See Goal #4 in the architecture notes for the root-cause diagnostic.
    console.warn(
      `[Genco] fetchCollectionByProgrammes fan-out for "${path}": ` +
      `could not batch programmes [${normalized.join(", ")}]. ` +
      `Falling back to per-programme fetches.`,
    );
    const results = await Promise.all(
      normalized.map((p) => fetchCollectionByProgramme<T>(path, p, ttlMs)),
    );
    const merged = new Map<string, DatabaseRecord<T>>();
    results.flat().forEach((r) => merged.set(r.id, r));
    const records = Array.from(merged.values());
    writeCachedValueTiered(cacheName, records);
    return records;
  })();

  inFlightRequests.set(cacheName, request);
  try {
    return await request;
  } finally {
    inFlightRequests.delete(cacheName);
  }
};

// --- Public API: Subscription (polling-based, replaces onValue) ---

const activePollers = new Map<string, { interval: ReturnType<typeof setInterval>; active: boolean }>();

/**
 * Polling-based subscribe: replaces `onValue()` realtime listener.
 * Polls the Cloud Function every 15 seconds instead of using a websocket.
 */
export const subscribeCollectionByProgramme = <T = Record<string, any>>(
  path: string,
  programme: string,
  onRecords: (records: Record<string, T>) => void,
  onError?: (error: Error) => void,
): (() => void) => {
  const pollerKey = `sub:${path}:${programme}`;
  const normalized = programme.trim().toUpperCase();
  if (!normalized) {
    onRecords({});
    return () => {};
  }

  let active = true;
  const poll = async () => {
    if (!active) return;
    try {
      // Use the collection's normal TTL instead of overriding to 10s.
      // The 30-second poll interval already handles staleness;
      // a shorter TTL just defeats the tiered cache on every cycle.
      const records = await fetchCollectionByProgramme<T>(path, normalized);
      if (!active) return;
      const map: Record<string, T> = {};
      records.forEach((r) => { map[r.id] = r as unknown as T; });
      onRecords(map);
    } catch (err) {
      if (active && onError) onError(err instanceof Error ? err : new Error(String(err)));
    }
  };

  // Initial fetch
  poll();

  // Poll every 30 seconds (reduced from 15s to reduce server load + network traffic)
  const interval = setInterval(poll, 30_000);
  activePollers.set(pollerKey, { interval, active: true });

  return () => {
    active = false;
    clearInterval(interval);
    activePollers.delete(pollerKey);
  };
};

export const subscribeCollectionByProgrammes = <T = Record<string, any>>(
  path: string,
  programmes: readonly string[],
  onRecords: (records: Record<string, T>) => void,
  onError?: (error: Error) => void,
): (() => void) => {
  const normalized = Array.from(
    new Set(programmes.map((p) => {
      const trimmed = p.trim().toUpperCase();
      if (trimmed === "KPMD 2" || trimmed === "KPMD-2") return "KPMD 2";
      return trimmed;
    }).filter(Boolean)),
  );
  if (normalized.length === 0) {
    onRecords({});
    return () => {};
  }

  const mergedByProgramme = { current: new Map<string, Record<string, T>>() };

  const unsubs = normalized.map((p) =>
    subscribeCollectionByProgramme<T>(path, p, (records) => {
      // Merge into parent callback
      mergedByProgramme.current.set(p, records);
      const all: Record<string, T> = {};
      mergedByProgramme.current.forEach((v) => Object.assign(all, v));
      onRecords(all);
    }, onError),
  );

  return () => {
    unsubs.forEach((u) => u());
  };
};

// --- Public API: Cache Invalidation ---

export const invalidateCollectionCache = (path: string): void => {
  // Clear client cache (both tiers)
  const baseKey = buildCacheKey(path);
  const prefixes = [
    baseKey,
    buildCacheKey(path, "programme:"),
    buildCacheKey(path, "programmes:"),
  ];
  prefixes.forEach((prefix) => {
    inFlightRequests.forEach((_, key) => { if (key.startsWith(prefix)) inFlightRequests.delete(key); });
    removeCachedValue(prefix);
    removeMemoryCache(prefix);
  });
  // Also clear by prefix in memory cache for broader invalidation
  invalidateMemoryCacheByPrefix(baseKey);
  // Clear version metadata so next fetch sends no sinceVersion
  clearVersionsByPrefix(baseKey);
};

// --- RTDB-compatible wrapper exports ---
// These let pages keep their existing code patterns (ref, set, push, update, remove, get, onValue)
// but route all operations through Cloud Functions HTTP endpoints.

/** Dummy db — not used for direct access, kept for API compatibility */
export const db = null as unknown as any;

/**
 * ref() — Returns a path string (NOT an RTDB Reference).
 * Usage: ref(db, "requisitions/abc123") → "requisitions/abc123"
 */
export const ref = (_db: any, pathOrRef: string): string => pathOrRef;

/**
 * set() — Overwrite a record via Cloud Functions.
 */
export const set = async (pathOrRef: string | { _path: string }, data: any): Promise<void> => {
  const path = typeof pathOrRef === "string" ? pathOrRef : (pathOrRef as any)._path;
  await apiPost("/api/set", { path, data });
  // Invalidate client cache
  const collectionPath = path.includes("/") ? path.split("/").slice(0, -1).join("/") : path;
  invalidateCollectionCache(collectionPath);
};

/**
 * update() — Merge data into a record via Cloud Functions.
 */
export const update = async (pathOrRef: string | { _path: string }, data: any): Promise<void> => {
  const path = typeof pathOrRef === "string" ? pathOrRef : (pathOrRef as any)._path;
  await apiPost("/api/update", { path, data });
  const collectionPath = path.includes("/") ? path.split("/").slice(0, -1).join("/") : path;
  invalidateCollectionCache(collectionPath);
};

/**
 * push() — Create a new child record via Cloud Functions.
 * If data is provided, creates the record in one call.
 * Returns an object with `.key` (the new record ID).
 */
export const push = async (
  pathOrRef: string | { _path: string },
  data?: any,
): Promise<{ key: string }> => {
  const path = typeof pathOrRef === "string" ? pathOrRef : (pathOrRef as any)._path;
  const result = await apiPost<{ id: string }>("/api/create", { path, data: data || null });
  const collectionPath = path.includes("/") ? path.split("/").slice(0, -1).join("/") : path;
  invalidateCollectionCache(collectionPath);
  return { key: result.id };
};

/**
 * remove() — Delete a record via Cloud Functions.
 */
export const remove = async (pathOrRef: string | { _path: string }): Promise<void> => {
  const path = typeof pathOrRef === "string" ? pathOrRef : (pathOrRef as any)._path;
  await apiDelete("/api/delete", { path });
  const collectionPath = path.includes("/") ? path.split("/").slice(0, -1).join("/") : path;
  invalidateCollectionCache(collectionPath);
};

/**
 * get() — Read a single record via Cloud Functions.
 * Returns a fake snapshot with .exists(), .val(), .key
 */
const createFakeSnapshot = (
  value: Record<string, any> | null,
  key: string | null,
): FakeSnapshot => ({
  exists: () => value !== null && value !== undefined,
  val: () => value,
  key,
  forEach: (callback) => {
    if (!value || typeof value !== "object") return false;
    for (const [childKey, childValue] of Object.entries(value)) {
      const shouldCancel = callback(
        createFakeSnapshot(childValue as Record<string, any>, childKey),
      );
      if (shouldCancel === true) return true;
    }
    return false;
  },
});

const recordsToSnapshotMap = (records: DatabaseRecord<Record<string, any>>[]) => {
  const obj: Record<string, any> = {};
  records.forEach((record) => {
    const { id, ...rest } = record;
    if (id) obj[id] = rest;
  });
  return obj;
};

const normalizeComparableValue = (value: unknown): string =>
  String(value ?? "").trim().toUpperCase();

const applyQueryFilters = <T extends Record<string, any>>(
  records: DatabaseRecord<T>[],
  filters: QueryDescriptor["filters"],
): DatabaseRecord<T>[] => {
  if (filters.length === 0) return records;

  return records.filter((record) =>
    filters.every((filter) => {
      const value = record[filter.field];

      if (filter.range === "startAt") {
        return value >= filter.value;
      }

      if (filter.range === "endAt") {
        return value <= filter.value;
      }

      if (filter.operator === "==") {
        return normalizeComparableValue(value) === normalizeComparableValue(filter.value);
      }

      return true;
    }),
  );
};

const fetchQueryRecords = async (
  descriptor: QueryDescriptor,
): Promise<DatabaseRecord<Record<string, any>>[]> => {
  const equalityFilter = descriptor.filters.find(
    (filter) =>
      filter.operator === "==" &&
      ["programme", "Programme"].includes(filter.field),
  );

  const canUseProgrammeEndpoint =
    equalityFilter &&
    descriptor.filters.every(
      (filter) =>
        filter === equalityFilter ||
        filter.range === "startAt" ||
        filter.range === "endAt",
    );

  const records = canUseProgrammeEndpoint
    ? await fetchCollectionByProgramme<Record<string, any>>(
        descriptor.path,
        String(equalityFilter.value),
      )
    : await fetchCollection<Record<string, any>>(descriptor.path);

  return applyQueryFilters(records, descriptor.filters);
};

export const get = async (pathOrRef: string | { _path: string } | QueryDescriptor): Promise<FakeSnapshot> => {
  if (typeof pathOrRef === "object" && (pathOrRef as QueryDescriptor)._type === "query") {
    const records = await fetchQueryRecords(pathOrRef as QueryDescriptor);
    const obj = recordsToSnapshotMap(records);
    return createFakeSnapshot(Object.keys(obj).length > 0 ? obj : null, (pathOrRef as QueryDescriptor).path);
  }

  const path = typeof pathOrRef === "string" ? pathOrRef : (pathOrRef as any)._path;
  try {
    const data = await apiGet<Record<string, any>>("/api/record", { path });
    return createFakeSnapshot(data, path.includes("/") ? path.split("/").pop() || null : path);
  } catch (err) {
    if (err instanceof Error && err.message.includes("404")) {
      return createFakeSnapshot(null, path.includes("/") ? path.split("/").pop() || null : path);
    }
    throw err;
  }
};

// --- Query helpers (for compatibility with onValue pattern) ---

type QueryDescriptor = {
  _type: "query";
  path: string;
  filters: Array<{ field: string; operator?: string; value: any; range?: string }>;
};

/**
 * query() — Build a query descriptor (no actual DB query).
 * Works with onValue() below to poll the server.
 */
export const query = (pathOrRef: string | QueryDescriptor, ...filters: any[]): QueryDescriptor => {
  if (typeof pathOrRef === "object" && (pathOrRef as QueryDescriptor)._type === "query") {
    return pathOrRef;
  }

  let activeField = "programme";
  const descriptors: QueryDescriptor["filters"] = [];

  filters.forEach((filter) => {
    if (filter?.field) {
      activeField = filter.field;
    }

    if (Object.prototype.hasOwnProperty.call(filter || {}, "value")) {
      descriptors.push({
        field: filter.field || activeField,
        operator: filter.operator,
        value: filter.value,
        range: filter.range,
      });
    }
  });

  return {
    _type: "query",
    path: pathOrRef as string,
    filters: descriptors,
  };
};

/**
 * orderByChild() — Returns a filter descriptor for query().
 */
export const orderByChild = (field: string) => ({ _queryFilter: true, field });

/**
 * equalTo() — Returns a filter descriptor for query().
 */
export const equalTo = (value: any) => ({ _queryFilter: true, value, operator: "==" });

/**
 * onValue() — Polling-based replacement for Firebase onValue().
 * Polls the Cloud Functions data endpoint every 30 seconds.
 */
export const onValue = (
  queryOrRef: string | QueryDescriptor,
  callback: (snapshot: FakeSnapshot) => void,
  errorCallback?: (error: Error) => void,
): (() => void) => {
  let path: string;
  let filters: Array<{ field: string; value: any }> = [];

  if (typeof queryOrRef === "string") {
    path = queryOrRef;
  } else {
    const q = queryOrRef as QueryDescriptor;
    path = q.path;
    filters = q.filters.map((f) => ({ field: f.field, value: f.value }));
  }

  let active = true;
  const poll = async () => {
    if (!active) return;
    try {
      // Use the collection's normal TTL instead of overriding to 10s.
      // The 30-second poll interval already handles staleness.
      const records = typeof queryOrRef === "string"
        ? await fetchCollection<Record<string, any>>(path)
        : await fetchQueryRecords({ _type: "query", path, filters });
      if (!active) return;
      const obj = recordsToSnapshotMap(records);
      callback(createFakeSnapshot(Object.keys(obj).length > 0 ? obj : null, path));
    } catch (err) {
      if (active && errorCallback) {
        errorCallback(err instanceof Error ? err : new Error(String(err)));
      }
    }
  };

  poll();
  const interval = setInterval(poll, 30_000);
  return () => {
    active = false;
    clearInterval(interval);
  };
};

// --- Server Timestamp placeholder ---
export const serverTimestamp = () => ({ ".sv": "timestamp" });

// --- Additional query helpers (no-ops, for API compatibility) ---
export const startAt = (value: any) => ({ _queryFilter: true, value, range: "startAt" });
export const endAt = (value: any) => ({ _queryFilter: true, value, range: "endAt" });
export const limitToFirst = (count: number) => ({ _queryFilter: true, value: count, range: "limitToFirst" });
export const limitToLast = (count: number) => ({ _queryFilter: true, value: count, range: "limitToLast" });

// --- Type placeholder (for Database type annotations) ---
export type Database = any;
