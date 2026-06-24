/**
 * Prefetch ALL dashboard collections once after login.
 *
 * This is the SINGLE ENTRY POINT for initial data fetching.
 * Call this once after the user profile is loaded and verified
 * (from AuthContext.tsx). Every page should find its data already
 * in cache (memory + localStorage tiers) and should NOT need to
 * hit the network again just because the user navigated to it.
 *
 * Uses Promise.allSettled so one failure doesn't block the others.
 */

import {
  fetchCollection,
  fetchCollectionByProgrammes,
} from "@/lib/firebase";

// ---------------------------------------------------------------------------
// Collections that don't need programme filtering (global / stable data)
// ---------------------------------------------------------------------------
const GLOBAL_COLLECTIONS = [
  "users",
  "fieldTeam",
  "programmes",
] as const;

// ---------------------------------------------------------------------------
// Collections scoped to the user's accessible programmes.
// Adding a collection here ensures every page that reads it via
// fetchCollection*/fetchCollectionByProgramme(s) gets a cache hit.
// ---------------------------------------------------------------------------
const PROGRAMME_SCOPED_COLLECTIONS = [
  "Recent Activities",
  "AnimalHealthActivities",
  "BoreholeStorage",
  "HayStorage",
  "Onboarding",
  "farmers",
  "fodderFarmers",
  "capacityBuilding",
  "offtakes",
  "orders",
  "requisitions",
  "activities",
  "boreholes",
  "training",
] as const;

/**
 * Fire-and-forget prefetch of ALL dashboard collections.
 *
 * @param accessibleProgrammes - The programmes the logged-in user can access
 *   (from resolveAccessibleProgrammes). If empty, per-programme prefetches
 *   are skipped but global collections are still fetched.
 */
export const prefetchCommonData = async (
  accessibleProgrammes: readonly string[] = [],
): Promise<void> => {
  // Phase 1: Global collections (no programme filter)
  await Promise.allSettled(
    GLOBAL_COLLECTIONS.map((path) => fetchCollection(path)),
  );

  // Phase 2: Programme-scoped collections
  if (accessibleProgrammes.length > 0) {
    await Promise.allSettled(
      PROGRAMME_SCOPED_COLLECTIONS.map((path) =>
        fetchCollectionByProgrammes(path, [...accessibleProgrammes]),
      ),
    );
  }

  console.log(
    `[Genco Prefetch] All data pre-warmed into cache ` +
    `(${GLOBAL_COLLECTIONS.length} global + ${PROGRAMME_SCOPED_COLLECTIONS.length} programme-scoped)`,
  );
};
